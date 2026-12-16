import { rm, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { CapabilityPolicy } from "../security/capabilities.js";
import type { SecureToolExecutor } from "../security/executor.js";
import type { InMemoryAuditLog } from "../security/audit.js";
import type { ToolAction } from "../security/types.js";
import { digestToolAction } from "../security/action-digest.js";
import type { WorkerManager } from "../workers/manager.js";
import type { SkillAcquisitionService } from "./acquisition.js";
import { FileSkillRegistry, digestProposal } from "./registry.js";
import { detectCapabilityGaps } from "./discovery.js";
import { assertJsonSchema } from "./schema-validation.js";
import { createHash } from "node:crypto";
import { canonicalJson } from "./registry.js";
import type { SkillInstallation, SkillProposal } from "./types.js";

export class SkillLifecycleService {
  private readonly registeredTools = new Map<string, { version: string; capabilities: readonly string[] }>();
  private readonly root: string;

  constructor(
    private readonly registry: FileSkillRegistry,
    private readonly capabilities: CapabilityPolicy,
    private readonly executor: SecureToolExecutor,
    private readonly workers: WorkerManager,
    rootDir: string,
    private readonly audit: InMemoryAuditLog,
    private readonly acquisition?: SkillAcquisitionService
  ) {
    this.root = resolve(rootDir);
  }

  async requestEnableApproval(skillId: string, version: string, explanation: string, ttlMs?: number): Promise<{ id: string; digest: string }> {
    const installation = await this.find(skillId, version);
    const approval = await this.registry.requestApproval(this.proposalFor(installation, explanation, "skill.enable"), ttlMs);
    return { id: approval.id, digest: approval.digest };
  }

  async detectGaps(requested: string[], registeredCapabilities: string[]) {
    const document = await this.registry.read();
    return detectCapabilityGaps(
      requested,
      document.installations.map(({ manifest, state }) => ({ capabilities: manifest.capabilities, state })),
      registeredCapabilities
    );
  }

  async enable(skillId: string, version: string, approvalId: string, expectedDigest: string): Promise<SkillInstallation> {
    const installation = await this.find(skillId, version);
    const document = await this.registry.read();
    const approval = document.approvals.find((item) => item.id === approvalId);
    if (!approval) throw new Error("Enable approval was not found.");
    if (approval.digest !== expectedDigest) throw new Error("Enable approval digest does not match the proposal.");
    if (approval.proposal.requestedAction !== "skill.enable") throw new Error("Approval is not bound to an enable action.");
    this.assertProposalMatches(approval.proposal, installation);
    await this.registry.consumeApproval(approvalId, approval.proposal);
    const current = await this.registry.update((doc) => {
      const item = this.requireInstallation(doc.installations, skillId, version);
      if (item.state !== "installed" && item.state !== "disabled") throw new Error(`Cannot enable a skill in state '${item.state}'.`);
      if (item.validationStatus !== "valid") throw new Error("Only a successfully validated skill can be enabled.");
      const duplicate = doc.installations.some((other) =>
        other.manifest.id === skillId && other.manifest.version !== version && other.state === "enabled"
      );
      if (duplicate) throw new Error("Another version of this skill is already enabled.");
      for (const dependency of item.manifest.dependencies) {
        const satisfied = doc.installations.some((other) =>
          other.state === "enabled" && other.manifest.dependencies.some((candidate) =>
            candidate.name === dependency.name && candidate.version === dependency.version
          )
        );
        if (!satisfied) throw new Error(`Required dependency '${dependency.name}@${dependency.version}' is not enabled.`);
      }
      item.state = "enabled";
      return item;
    });
    this.registerTool(current.manifest);
    return current;
  }

  async disable(skillId: string, version: string): Promise<SkillInstallation> {
    throw new Error("Disable requires an explicit approval; use requestDisableApproval.");
  }

  async requestDisableApproval(skillId: string, version: string, explanation: string, ttlMs?: number): Promise<{ id: string; digest: string }> {
    const installation = await this.find(skillId, version);
    const approval = await this.registry.requestApproval(this.proposalFor(installation, explanation, "skill.disable"), ttlMs);
    return { id: approval.id, digest: approval.digest };
  }

  async disableApproved(skillId: string, version: string, approvalId: string, expectedDigest: string): Promise<SkillInstallation> {
    const installation = await this.find(skillId, version);
    const document = await this.registry.read();
    const approval = document.approvals.find((item) => item.id === approvalId);
    if (!approval || approval.digest !== expectedDigest || approval.proposal.requestedAction !== "skill.disable") {
      throw new Error("A matching explicit disable approval is required.");
    }
    this.assertProposalMatches(approval.proposal, installation);
    await this.registry.consumeApproval(approvalId, approval.proposal);
    const disabled = await this.registry.update((doc) => {
      const item = this.requireInstallation(doc.installations, skillId, version);
      if (item.state !== "enabled") throw new Error(`Cannot disable a skill in state '${item.state}'.`);
      item.state = "disabled";
      return item;
    });
    this.unregisterTool(disabled.manifest);
    return disabled;
  }

  async install(approvalId: string, proposal: SkillProposal, expectedDigest: string, signal?: AbortSignal): Promise<SkillInstallation> {
    if (!this.acquisition) throw new Error("Skill acquisition is not configured.");
    return this.acquisition.install(approvalId, proposal, expectedDigest, signal);
  }

  async update(oldSkillId: string, oldVersion: string, newSkillId: string, newVersion: string, approvalId: string, proposal: SkillProposal, digest: string, signal?: AbortSignal): Promise<SkillInstallation> {
    if (!this.acquisition) throw new Error("Skill acquisition is not configured.");
    if (oldSkillId !== newSkillId) throw new Error("A skill update must retain the same skill ID.");
    if (oldSkillId !== proposal.skillId || newSkillId !== proposal.skillId) throw new Error("Update approval is bound to a different skill ID.");
    if (proposal.manifestVersion !== newVersion) throw new Error("Update approval is bound to a different target version.");
    if (proposal.requestedAction !== "skill.update") throw new Error("Install approvals cannot authorize a skill update.");
    const approvalDocument = await this.registry.read();
    const approval = approvalDocument.approvals.find((item) => item.id === approvalId);
    if (!approval) throw new Error("Update approval was not found.");
    if (approval.status !== "approved") throw new Error(`Update approval is ${approval.status}, not approved.`);
    if (approval.digest !== digest || digestProposal(proposal) !== digest) throw new Error("Update approval digest mismatch.");
    if (digestProposal(approval.proposal) !== digest || canonicalJson(approval.proposal) !== canonicalJson(proposal)) {
      throw new Error("Update approval does not exactly match the proposed artifact.");
    }
    if (approval.proposal.requestedAction !== "skill.update" ||
        approval.proposal.skillId !== oldSkillId ||
        approval.proposal.manifestVersion !== newVersion) {
      throw new Error("Approval is not bound to the exact update operation.");
    }
    const previous = await this.find(oldSkillId, oldVersion);
    if (previous.state === "removed") throw new Error("The active installed version is no longer available.");
    if (previous.manifest.version !== oldVersion) throw new Error("Active installed version mismatch.");
    if (proposal.commit === previous.manifest.source.commit) throw new Error("Update approval commit must be a new pinned revision.");
    if (proposal.repository !== previous.manifest.source.repository) throw new Error("Update approval repository mismatch.");
    if (proposal.license !== previous.manifest.license) throw new Error("Update approval license mismatch.");
    if (proposal.capabilities.length !== previous.manifest.capabilities.length ||
        proposal.capabilities.some((capability) => !previous.manifest.capabilities.includes(capability))) {
      throw new Error("Skill capability changes require a separate skill migration and are not allowed by update.");
    }
    if (proposal.permissions.length !== previous.manifest.permissions.length ||
        proposal.permissions.some((capability) => !previous.manifest.permissions.includes(capability))) {
      throw new Error("Skill permission changes require a separate skill migration and are not allowed by update.");
    }
    const targetExists = approvalDocument.installations.some((item) =>
      item.manifest.id === newSkillId && item.manifest.version === newVersion && item.state !== "removed"
    );
    if (targetExists) throw new Error("Target skill version is already installed.");
    if (previous.state === "enabled") await this.disableInternal(oldSkillId, oldVersion);
    try {
      const acquired = await this.acquisition.install(approvalId, proposal, digest, signal);
      if (acquired.manifest.id !== newSkillId || acquired.manifest.version !== newVersion) {
        throw new Error("Approved update artifact does not match the requested skill version.");
      }
      if (canonicalJson(acquired.manifest.capabilities) !== canonicalJson(previous.manifest.capabilities) ||
          canonicalJson(acquired.manifest.permissions) !== canonicalJson(previous.manifest.permissions) ||
          acquired.manifest.runtime.operation !== previous.manifest.runtime.operation) {
        await this.removeFailedTarget(acquired);
        throw new Error("Updated skill capabilities, permissions, or runtime differ from the installed version.");
      }
      return acquired;
    } catch (error) {
      if (previous.state === "enabled") await this.enablePreviousAfterFailure(previous);
      throw error;
    }
  }

  async requestRollbackApproval(skillId: string, currentVersion: string, previousVersion: string, explanation: string, ttlMs?: number): Promise<{ id: string; digest: string }> {
    const current = await this.find(skillId, currentVersion);
    if (current.state !== "enabled") throw new Error("Rollback source version must be the currently enabled version.");
    const target = await this.find(skillId, previousVersion);
    if (target.state === "enabled") throw new Error("Rollback target is already enabled.");
    const approval = await this.registry.requestApproval(this.proposalFor(target, explanation, "skill.rollback"), ttlMs);
    return { id: approval.id, digest: approval.digest };
  }

  async rollback(skillId: string, currentVersion: string, previousVersion: string, approvalId: string, expectedDigest: string): Promise<SkillInstallation> {
    const target = await this.find(skillId, previousVersion);
    const current = await this.find(skillId, currentVersion);
    if (current.state !== "enabled") throw new Error("Rollback source version must be the currently enabled version.");
    if (target.state === "enabled") throw new Error("Rollback target is already enabled.");
    if (target.validationStatus !== "valid" || target.state === "removed") throw new Error("Rollback target is not an available validated installation.");
    const anotherEnabledVersion = (await this.registry.read()).installations.some((item) =>
      item.manifest.id === skillId && item.manifest.version !== currentVersion &&
      item.manifest.version !== previousVersion && item.state === "enabled"
    );
    if (anotherEnabledVersion) throw new Error("Cannot roll back while another version of this skill is enabled.");
    const document = await this.registry.read();
    const approval = document.approvals.find((item) => item.id === approvalId);
    if (!approval || approval.digest !== expectedDigest) throw new Error("A matching explicit rollback approval is required.");
    if (approval.proposal.requestedAction !== "skill.rollback") throw new Error("Approval is not bound to a rollback action.");
    this.assertProposalMatches(approval.proposal, target);
    await this.registry.consumeApproval(approvalId, approval.proposal);
    const enabled = await this.registry.update((doc) => {
      const currentItem = this.requireInstallation(doc.installations, skillId, currentVersion);
      const targetItem = this.requireInstallation(doc.installations, skillId, previousVersion);
      if (currentItem.state !== "enabled") throw new Error("Rollback source version must be the currently enabled version.");
      if (targetItem.state === "enabled" || targetItem.validationStatus !== "valid" || targetItem.state === "removed") {
        throw new Error("Rollback target is not an available inactive validated installation.");
      }
      const anotherEnabledVersion = doc.installations.some((item) =>
        item.manifest.id === skillId && item.manifest.version !== currentVersion &&
        item.manifest.version !== previousVersion && item.state === "enabled"
      );
      if (anotherEnabledVersion) throw new Error("Cannot roll back while another version of this skill is enabled.");
      currentItem.state = "disabled";
      targetItem.state = "enabled";
      return targetItem;
    });
    this.unregisterTool(current.manifest);
    this.registerTool(enabled.manifest);
    return enabled;
  }

  async uninstall(skillId: string, version: string, approvalId: string, expectedDigest: string): Promise<void> {
    const installation = await this.find(skillId, version);
    const document = await this.registry.read();
    const approval = document.approvals.find((item) => item.id === approvalId);
    if (!approval || approval.digest !== expectedDigest) throw new Error("A matching explicit uninstall approval is required.");
    if (approval.proposal.requestedAction !== "skill.uninstall") throw new Error("Approval is not bound to an uninstall action.");
    this.assertProposalMatches(approval.proposal, installation);
    await this.registry.consumeApproval(approvalId, approval.proposal);
    const path = resolve(this.root, `${skillId}-${version}-${installation.manifest.source.commit.slice(0, 12)}`);
    if (!path.startsWith(`${this.root}${sep}`) || await realpath(this.root) !== this.root) throw new Error("Skill removal path is outside the canonical installation root.");
    await rm(path, { recursive: true, force: true });
    await this.registry.update((doc) => {
      const item = this.requireInstallation(doc.installations, skillId, version);
      item.state = "removed";
    });
    this.unregisterTool(installation.manifest);
  }

  async requestUninstallApproval(skillId: string, version: string, explanation: string, ttlMs?: number): Promise<{ id: string; digest: string }> {
    const installation = await this.find(skillId, version);
    const approval = await this.registry.requestApproval(this.proposalFor(installation, explanation, "skill.uninstall"), ttlMs);
    return { id: approval.id, digest: approval.digest };
  }

  async invoke(input: {
    skillId: string;
    version: string;
    taskId: string;
    agentId: string;
    actorId: string;
    operation: string;
    input: Record<string, unknown>;
    approvalId?: string;
    signal?: AbortSignal;
  }): Promise<unknown> {
    const installation = await this.find(input.skillId, input.version);
    if (installation.state !== "enabled") throw new Error("Only enabled skills may be invoked.");
    if (installation.manifest.runtime.operation !== input.operation) throw new Error("Requested operation is not declared by this skill.");
    if (!installation.manifest.permissions.length) throw new Error("Skill declares no executable capability.");
    if (!input.actorId.trim()) throw new Error("A trusted actor identity is required for skill invocation.");
    assertJsonSchema(installation.manifest.inputSchema, input.input);
    const action: ToolAction = {
      taskId: input.taskId,
      agentId: input.agentId,
      toolId: this.toolId(installation.manifest),
      capability: installation.manifest.permissions[0]!,
      arguments: { operation: input.operation, input: input.input, skillVersion: input.version }
    };
    for (const capability of installation.manifest.permissions) {
      const permissionAction = { ...action, capability };
      try {
        this.capabilities.assertAllowed(permissionAction);
      } catch (error) {
        await this.audit.append({
          taskId: input.taskId,
          agentId: input.agentId,
          toolId: action.toolId,
          capability,
          actionDigest: digestToolAction(permissionAction),
          outcome: "permission_denied",
          actorId: input.actorId,
          approvalId: input.approvalId ?? null,
          detail: "Declared skill permission was denied by task-scoped capability policy."
        });
        throw error;
      }
      await this.audit.append({
        taskId: input.taskId,
        agentId: input.agentId,
        toolId: action.toolId,
        capability,
        actionDigest: digestToolAction(permissionAction),
        outcome: "permission_allowed",
        actorId: input.actorId,
        approvalId: input.approvalId ?? null,
        detail: "Declared skill permission was allowed by task-scoped capability policy."
      });
    }
    this.registerTool(installation.manifest);
    return this.executor.execute({
      action,
      actorId: input.actorId,
      ...(input.approvalId ? { approvalId: input.approvalId } : {}),
      ...(input.signal ? { signal: input.signal } : {})
    });
  }

  private async enablePreviousAfterFailure(previous: SkillInstallation): Promise<void> {
    const restored = await this.registry.update((document) => {
      const item = this.requireInstallation(document.installations, previous.manifest.id, previous.manifest.version);
      if (item.state === "disabled") item.state = "enabled";
      if (item.state !== "enabled") throw new Error("Previous skill version could not be restored after a failed update.");
      return item;
    });
    this.registerTool(restored.manifest);
  }

  private async removeFailedTarget(target: SkillInstallation): Promise<void> {
    const path = resolve(this.root, `${target.manifest.id}-${target.manifest.version}-${target.manifest.source.commit.slice(0, 12)}`);
    if (!path.startsWith(`${this.root}${sep}`) || await realpath(this.root) !== this.root) {
      throw new Error("Failed update target removal path is outside the canonical skill root.");
    }
    await rm(path, { recursive: true, force: true });
    await this.registry.update((document) => {
      const item = document.installations.find((entry) =>
        entry.manifest.id === target.manifest.id && entry.manifest.version === target.manifest.version
      );
      if (item) item.state = "removed";
    });
  }

  private async disableInternal(skillId: string, version: string): Promise<SkillInstallation> {
    const disabled = await this.registry.update((document) => {
      const item = this.requireInstallation(document.installations, skillId, version);
      if (item.state !== "enabled") throw new Error(`Cannot disable a skill in state '${item.state}'.`);
      item.state = "disabled";
      return item;
    });
    this.unregisterTool(disabled.manifest);
    return disabled;
  }

  private registerTool(manifest: SkillInstallation["manifest"]): void {
    const toolId = this.toolId(manifest);
    const existing = this.registeredTools.get(toolId);
    if (existing) {
      if (existing.version !== manifest.version ||
          canonicalJson(existing.capabilities) !== canonicalJson(manifest.permissions)) {
        throw new Error("Stale or mismatched skill tool registration.");
      }
      return;
    }
    for (const [registeredId, registration] of this.registeredTools) {
      if (registeredId.startsWith(`skill.${manifest.id}@`) && registration.version !== manifest.version) {
        this.unregisterToolById(registeredId);
      }
    }
    this.executor.registerTool(toolId, async (args, context) => {
      const current = await this.find(manifest.id, String(args.skillVersion ?? ""));
      if (current.state !== "enabled") throw new Error("Skill was disabled before worker dispatch.");
      const operation = String(args.operation ?? "");
      if (current.manifest.runtime.operation !== operation) throw new Error("Skill requested an undeclared worker operation.");
      const input = args.input;
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Skill input must be an object.");
      for (const capability of current.manifest.permissions) {
        this.capabilities.assertAllowed({
          taskId: context.taskId,
          agentId: context.agentId,
          toolId: context.toolId,
          capability,
          arguments: { operation, input, skillVersion: current.manifest.version }
        });
      }
      const result = await this.workers.run({
        taskId: context.taskId,
        operation: current.manifest.runtime.operation,
        input: input as Record<string, unknown>,
        ...(context.signal ? { signal: context.signal } : {})
      });
      assertJsonSchema(current.manifest.outputSchema, result);
      return { skillId: current.manifest.id, version: current.manifest.version, operation, result };
    }, manifest.permissions[0]);
    this.registeredTools.set(toolId, { version: manifest.version, capabilities: manifest.permissions });
  }

  private toolId(manifest: SkillInstallation["manifest"]): string {
    return `skill.${manifest.id}@${manifest.version}.invoke`;
  }

  private unregisterTool(manifest: SkillInstallation["manifest"]): void {
    this.unregisterToolById(this.toolId(manifest));
  }

  private unregisterToolById(toolId: string): void {
    this.registeredTools.delete(toolId);
    this.executor.unregisterTool(toolId);
  }

  private async find(skillId: string, version: string): Promise<SkillInstallation> {
    const document = await this.registry.read();
    const result = document.installations.find((item) => item.manifest.id === skillId && item.manifest.version === version);
    if (!result) throw new Error(`Skill '${skillId}@${version}' is not registered.`);
    return result;
  }

  private requireInstallation(installations: SkillInstallation[], skillId: string, version: string): SkillInstallation {
    const result = installations.find((item) => item.manifest.id === skillId && item.manifest.version === version);
    if (!result) throw new Error(`Skill '${skillId}@${version}' is not registered.`);
    return result;
  }

  private proposalFor(
    installation: SkillInstallation,
    explanation: string,
    requestedAction: SkillProposal["requestedAction"] = "skill.enable"
  ): SkillProposal {
    return {
      skillId: installation.manifest.id,
      manifestVersion: installation.manifest.version,
      repository: installation.manifest.source.repository,
      commit: installation.manifest.source.commit,
      license: installation.manifest.license,
      capabilities: installation.manifest.capabilities,
      dependencies: installation.manifest.dependencies,
      permissions: installation.manifest.permissions,
      manifestDigest: createHash("sha256").update(canonicalJson(installation.manifest)).digest("hex"),
      requestedAction,
      explanation,
      securityFindings: ["Installed source was checked against the supported manifest and content policy."],
      limitations: []
    };
  }

  private assertProposalMatches(proposal: SkillProposal, installation: SkillInstallation): void {
    const manifestDigest = createHash("sha256").update(canonicalJson(installation.manifest)).digest("hex");
    if (proposal.repository !== installation.manifest.source.repository ||
        proposal.commit !== installation.manifest.source.commit ||
        proposal.license !== installation.manifest.license ||
        proposal.skillId !== installation.manifest.id ||
        proposal.manifestVersion !== installation.manifest.version ||
        proposal.manifestDigest !== manifestDigest ||
        canonicalJson(proposal.capabilities) !== canonicalJson(installation.manifest.capabilities) ||
        canonicalJson(proposal.dependencies) !== canonicalJson(installation.manifest.dependencies) ||
        canonicalJson(proposal.permissions) !== canonicalJson(installation.manifest.permissions)) {
      throw new Error("Approval does not match the exact installed skill artifact and requested permissions.");
    }
  }
}
