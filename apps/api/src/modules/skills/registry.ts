import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  SkillProposalSchema,
  SkillRegistryDocumentSchema,
  type SkillApproval,
  type SkillProposal,
  type SkillRegistryDocument
} from "./types.js";

const EMPTY: SkillRegistryDocument = { version: 1, activities: [], installations: [], approvals: [] };

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function digestProposal(proposal: SkillProposal): string {
  return createHash("sha256").update(canonicalJson(proposal)).digest("hex");
}

export class FileSkillRegistry {
  private static readonly queues = new Map<string, Promise<void>>();
  private readonly filePath: string;

  constructor(filePath: string) {
    if (!filePath.trim()) throw new Error("A registry file path is required.");
    this.filePath = resolve(filePath);
  }

  async read(): Promise<SkillRegistryDocument> {
    await (FileSkillRegistry.queues.get(this.filePath) ?? Promise.resolve());
    return structuredClone(await this.readDocument());
  }

  async update<T>(change: (document: SkillRegistryDocument) => T): Promise<T> {
    return this.exclusive(async () => {
      const document = await this.readDocument();
      const result = change(document);
      SkillRegistryDocumentSchema.parse(document);
      await this.writeDocument(document);
      return structuredClone(result);
    });
  }

  async requestApproval(proposalInput: SkillProposal, ttlMs = 10 * 60 * 1000, now = new Date()): Promise<SkillApproval> {
    const proposal = SkillProposalSchema.parse(proposalInput);
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 24 * 60 * 60 * 1000) {
      throw new Error("Skill proposal approval TTL must be between 1 second and 24 hours.");
    }
    const digest = digestProposal(proposal);
    return this.update((document) => {
      const active = document.approvals.find((approval) =>
        approval.digest === digest &&
        (approval.status === "pending" || approval.status === "approved") &&
        Date.parse(approval.expiresAt) > now.getTime()
      );
      if (active) return active;
      const approval: SkillApproval = {
        id: randomUUID(),
        digest,
        proposal,
        status: "pending",
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
        decidedAt: null,
        decidedBy: null
      };
      document.approvals.push(approval);
      this.upsertActivity(document, proposal.repository, proposal.commit, "proposed", "Approval requested for exact proposal digest.");
      return approval;
    });
  }

  async recordDiscovery(repository: string, commit: string, evidence: string[]): Promise<void> {
    await this.update((document) => {
      const current = document.activities.find((item) => item.repository === repository && item.commit === commit);
      if (current && current.state !== "discovered") return;
      this.upsertActivity(document, repository, commit, "discovered", evidence.join("\n").slice(0, 2_000));
    });
  }

  async decideApproval(
    id: string,
    decision: "approved" | "rejected",
    actorId: string,
    expectedDigest: string,
    now = new Date()
  ): Promise<SkillApproval> {
    if (!actorId.trim()) throw new Error("A trusted human actor identity is required.");
    return this.update((document) => {
      const approval = document.approvals.find((item) => item.id === id);
      if (!approval) throw new Error("Skill proposal approval was not found.");
      if (approval.digest !== expectedDigest || digestProposal(approval.proposal) !== expectedDigest) {
        throw new Error("Skill approval digest does not match the complete proposal.");
      }
      if (approval.status !== "pending") throw new Error(`Skill approval is ${approval.status}, not pending.`);
      if (Date.parse(approval.expiresAt) <= now.getTime()) {
        approval.status = "expired";
        this.upsertActivity(document, approval.proposal.repository, approval.proposal.commit, "expired", "Approval expired before a decision.");
        return approval;
      }
      approval.status = decision;
      approval.decidedAt = now.toISOString();
      approval.decidedBy = actorId;
      this.upsertActivity(document, approval.proposal.repository, approval.proposal.commit, decision === "approved" ? "approved" : "rejected", null);
      return approval;
    });
  }

  async consumeApproval(id: string, proposalInput: SkillProposal, now = new Date()): Promise<SkillApproval> {
    const proposal = SkillProposalSchema.parse(proposalInput);
    const digest = digestProposal(proposal);
    const result = await this.update((document) => {
      const approval = document.approvals.find((item) => item.id === id);
      if (!approval) throw new Error("Skill proposal approval was not found.");
      if (approval.status !== "approved") throw new Error(`Skill proposal cannot be installed while approval is ${approval.status}.`);
      if (Date.parse(approval.expiresAt) <= now.getTime()) {
        approval.status = "expired";
        this.upsertActivity(document, approval.proposal.repository, approval.proposal.commit, "expired", "Approval expired before acquisition.");
        return approval;
      }
      if (approval.digest !== digest || canonicalJson(approval.proposal) !== canonicalJson(proposal)) {
        throw new Error("Approved skill artifact does not exactly match the proposal.");
      }
      approval.status = "consumed";
      return approval;
    });
    if (result.status === "expired") throw new Error("Skill proposal approval has expired.");
    return result;
  }

  async cancelApproval(id: string, actorId: string, now = new Date()): Promise<SkillApproval> {
    if (!actorId.trim()) throw new Error("A trusted actor identity is required.");
    return this.update((document) => {
      const approval = document.approvals.find((item) => item.id === id);
      if (!approval) throw new Error("Skill proposal approval was not found.");
      if (!["pending", "approved"].includes(approval.status)) {
        throw new Error(`Skill approval cannot be cancelled while ${approval.status}.`);
      }
      if (Date.parse(approval.expiresAt) <= now.getTime()) {
        approval.status = "expired";
      } else {
        approval.status = "rejected";
        approval.decidedAt = now.toISOString();
        approval.decidedBy = actorId;
        this.upsertActivity(document, approval.proposal.repository, approval.proposal.commit, "rejected", "Approval cancelled.");
      }
      return approval;
    });
  }

  private async readDocument(): Promise<SkillRegistryDocument> {
    try {
      const info = await lstat(this.filePath);
      if (info.isSymbolicLink() || !info.isFile()) throw new Error("Skill registry path must be a regular, non-symlink file.");
      return SkillRegistryDocumentSchema.parse(JSON.parse(await readFile(this.filePath, "utf8")));
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return structuredClone(EMPTY);
      throw error;
    }
  }

  private async writeDocument(document: SkillRegistryDocument): Promise<void> {
    const parent = dirname(this.filePath);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const canonicalParent = await realpath(parent);
    if (canonicalParent !== parent) throw new Error("Skill registry directory must not contain symlink components.");
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(document)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }

    try {
      await rename(temporary, this.filePath);
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  private upsertActivity(
    document: SkillRegistryDocument,
    repository: string,
    commit: string,
    state: SkillRegistryDocument["activities"][number]["state"],
    detail: string | null
  ): void {
    const activity = document.activities.find((item) => item.repository === repository && item.commit === commit);
    if (activity) {
      activity.state = state;
      activity.updatedAt = new Date().toISOString();
      activity.detail = detail;
    } else {
      document.activities.push({ id: randomUUID(), repository, commit, state, updatedAt: new Date().toISOString(), detail });
    }
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = FileSkillRegistry.queues.get(this.filePath) ?? Promise.resolve();
    const tail = new Promise<void>((resolvePromise) => { release = resolvePromise; });
    FileSkillRegistry.queues.set(this.filePath, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (FileSkillRegistry.queues.get(this.filePath) === tail) FileSkillRegistry.queues.delete(this.filePath);
    }
  }
}
