import { ApprovalService } from "./approvals.js";
import { digestToolAction } from "./action-digest.js";
import { CapabilityPolicy } from "./capabilities.js";
import type { AuditLog } from "./types.js";
import {
  CapabilitySchema,
  SecurityError,
  ToolActionSchema,
  type ApprovalRecord,
  type ToolAction,
  type ToolHandler,
  type ToolExecutionContext
} from "./types.js";

export interface ToolExecutionRequest {
  action: ToolAction;
  actorId: string;
  approvalId?: string;
  signal?: AbortSignal;
}

export interface ApprovalPolicy {
  requiresApproval(action: ToolAction): boolean;
}

export class SensitiveCapabilityApprovalPolicy implements ApprovalPolicy {
  private readonly sensitiveVerbs = new Set([
    "write", "delete", "remove", "overwrite", "execute", "publish", "submit",
    "send", "purchase", "transfer", "install", "deploy", "share", "destructive"
  ]);

  constructor(private readonly sensitiveCapabilities: ReadonlySet<string> = new Set([
    "filesystem.write",
    "browser.submit",
    "browser.download",
    "external.publish",
    "system.execute",
    "tool.destructive"
  ])) {}

  requiresApproval(action: ToolAction): boolean {
    if (this.sensitiveCapabilities.has(action.capability)) return true;
    return action.capability.split(/[._-]/).some((part) => this.sensitiveVerbs.has(part));
  }
}

export class ApprovalRequiredError extends SecurityError {
  constructor(readonly approval: ApprovalRecord) {
    super(`Human approval is required. Approval request ID: ${approval.id}`, "APPROVAL_REQUIRED");
    this.name = "ApprovalRequiredError";
  }
}

export class SecureToolExecutor {
  private readonly handlers = new Map<string, { handler: ToolHandler; capability: string }>();

  constructor(
    private readonly capabilities: CapabilityPolicy,
    private readonly approvals: ApprovalService,
    private readonly audit: AuditLog,
    private readonly approvalPolicy: ApprovalPolicy = new SensitiveCapabilityApprovalPolicy()
  ) {}

  registerTool(toolId: string, handler: ToolHandler, requiredCapability: string = toolId): void {
    if (!toolId.trim() || this.handlers.has(toolId)) throw new Error("Tool ID must be non-empty and unique.");
    const capability = CapabilitySchema.parse(requiredCapability);
    this.handlers.set(toolId, { handler, capability });
  }

  replaceTool(toolId: string, handler: ToolHandler, requiredCapability: string): void {
    if (!toolId.trim()) throw new Error("Tool ID must be non-empty.");
    const capability = CapabilitySchema.parse(requiredCapability);
    this.handlers.set(toolId, { handler, capability });
  }

  unregisterTool(toolId: string): boolean {
    return this.handlers.delete(toolId);
  }

  async requestApproval(actionInput: ToolAction, actorId: string, ttlMs?: number): Promise<ApprovalRecord> {
    this.assertActor(actorId);
    const action = ToolActionSchema.parse(actionInput);
    const digest = digestToolAction(action);
    try {
      await this.capabilities.assertAllowed(action);
    } catch (error) {
      await this.writeAudit(action, actorId, "blocked", null, "Capability policy denied the approval request.", digest);
      throw error;
    }
    if (!this.approvalPolicy.requiresApproval(action)) {
      throw new Error("This action does not require human approval under the active policy.");
    }
    const approval = await this.approvals.request(action, ttlMs);
    await this.writeAudit(action, actorId, "approval_required", approval.id, "Approval request created.", digest);
    return approval;
  }

  async approve(approvalId: string, actorId: string, reason: string | null = null): Promise<ApprovalRecord> {
    const approval = await this.approvals.approve(approvalId, actorId, reason);
    const outcome = approval.status === "expired" ? "expired" : "approved";
    await this.writeAuditFromApproval(approval, actorId, outcome, "Approval decision recorded.");
    return approval;
  }

  async reject(approvalId: string, actorId: string, reason: string | null = null): Promise<ApprovalRecord> {
    const approval = await this.approvals.reject(approvalId, actorId, reason);
    const outcome = approval.status === "expired" ? "expired" : "rejected";
    await this.writeAuditFromApproval(approval, actorId, outcome, "Approval decision recorded.");
    return approval;
  }

  async cancelApproval(approvalId: string, actorId: string, reason: string | null = null): Promise<ApprovalRecord> {
    const approval = await this.approvals.cancel(approvalId, actorId, reason);
    const outcome = approval.status === "expired" ? "expired" : "cancelled";
    await this.writeAuditFromApproval(approval, actorId, outcome, "Approval request cancelled or expired.");
    return approval;
  }

  async execute<T = unknown>(request: ToolExecutionRequest): Promise<T> {
    this.assertActor(request.actorId);
    const action = ToolActionSchema.parse(request.action);
    const digest = digestToolAction(action);

    try {
      await this.capabilities.assertAllowed(action);
    } catch (error) {
      await this.writeAudit(action, request.actorId, "blocked", request.approvalId ?? null, "Capability policy denied tool execution.", digest);
      throw error;
    }

    const registration = this.handlers.get(action.toolId);
    if (!registration) {
      await this.writeAudit(action, request.actorId, "blocked", request.approvalId ?? null, "Tool is not registered.", digest);
      throw new SecurityError("Tool is not registered.", "TOOL_NOT_FOUND");
    }
    if (action.capability !== registration.capability) {
      await this.writeAudit(action, request.actorId, "blocked", request.approvalId ?? null, "Action capability does not match the registered tool requirement.", digest);
      throw new SecurityError("Action capability does not match the registered tool requirement.", "CAPABILITY_DENIED");
    }

    let consumedApproval: ApprovalRecord | null = null;
    if (this.approvalPolicy.requiresApproval(action)) {
      if (!request.approvalId) {
        const approval = await this.approvals.request(action);
        await this.writeAudit(action, request.actorId, "approval_required", approval.id, "Execution blocked pending human approval.", digest);
        throw new ApprovalRequiredError(approval);
      }
      try {
        consumedApproval = await this.approvals.consume(request.approvalId, action);
        await this.writeAudit(action, request.actorId, "approved", consumedApproval.id, "Single-use approval consumed.", digest);
      } catch (error) {
        const outcome = error instanceof SecurityError && error.code === "APPROVAL_EXPIRED" ? "expired" : "blocked";
        await this.writeAudit(action, request.actorId, outcome, request.approvalId, "Approval validation failed.", digest);
        throw error;
      }
    } else if (request.approvalId) {
      await this.writeAudit(action, request.actorId, "blocked", request.approvalId, "Unexpected approval supplied for an action outside the approval policy.", digest);
      throw new SecurityError("This action does not accept an approval token.", "APPROVAL_MISMATCH");
    }

    const context: ToolExecutionContext = {
      taskId: action.taskId,
      agentId: action.agentId,
      toolId: action.toolId,
      ...(request.signal ? { signal: request.signal } : {})
    };
    try {
      // Re-check after asynchronous approval handling and immediately before dispatch.
      await this.capabilities.assertAllowed(action);
      if (request.signal?.aborted) throw new Error("Tool execution was cancelled before dispatch.");
      const result = await registration.handler(action.arguments, context) as T;
      await this.writeAudit(action, request.actorId, "executed", consumedApproval?.id ?? null, "Tool execution completed.", digest);
      return result;
    } catch (error) {
      const permissionDenied = error instanceof SecurityError && error.code === "CAPABILITY_DENIED";
      await this.writeAudit(
        action,
        request.actorId,
        permissionDenied ? "blocked" : "failed",
        consumedApproval?.id ?? null,
        permissionDenied ? "Capability was revoked before tool dispatch." : "Tool execution failed or was cancelled.",
        digest
      );
      throw error;
    }
  }

  private assertActor(actorId: string): void {
    if (!actorId.trim()) throw new Error("A trusted actor identity is required.");
  }

  private async writeAudit(
    action: ToolAction,
    actorId: string,
    outcome: "blocked" | "approval_required" | "approved" | "rejected" | "expired" | "cancelled" | "executed" | "failed",
    approvalId: string | null,
    detail: string | null,
    actionDigest = digestToolAction(action)
  ): Promise<void> {
    await this.audit.append({
      taskId: action.taskId,
      agentId: action.agentId,
      toolId: action.toolId,
      capability: action.capability,
      actionDigest,
      outcome,
      actorId,
      approvalId,
      detail
    });
  }

  private async writeAuditFromApproval(
    approval: ApprovalRecord,
    actorId: string,
    outcome: "approved" | "rejected" | "expired" | "cancelled",
    detail: string | null
  ): Promise<void> {
    await this.audit.append({
      taskId: approval.taskId,
      agentId: approval.agentId,
      toolId: approval.toolId,
      capability: approval.capability,
      actionDigest: approval.actionDigest,
      outcome,
      actorId,
      approvalId: approval.id,
      detail
    });
  }
}
