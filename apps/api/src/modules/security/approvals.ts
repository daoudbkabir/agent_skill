import { randomUUID } from "node:crypto";
import { digestToolAction } from "./action-digest.js";
import { SecurityError, ToolActionSchema, type ApprovalRecord, type ApprovalStatus, type ToolAction } from "./types.js";

export class InMemoryApprovalRepository {
  private readonly records = new Map<string, ApprovalRecord>();
  private writeQueue: Promise<void> = Promise.resolve();

  async create(record: ApprovalRecord): Promise<ApprovalRecord> {
    return this.write(() => {
      const existing = [...this.records.values()].find((item) =>
        item.actionDigest === record.actionDigest &&
        (item.status === "pending" || item.status === "approved") &&
        Date.parse(item.expiresAt) > Date.parse(record.requestedAt)
      );
      if (existing) return structuredClone(existing);
      if (this.records.has(record.id)) throw new Error("Approval ID already exists.");
      this.records.set(record.id, structuredClone(record));
      return structuredClone(record);
    });
  }

  async get(id: string): Promise<ApprovalRecord | null> {
    await this.writeQueue;
    const record = this.records.get(id);
    return record ? structuredClone(record) : null;
  }

  async list(taskId?: string): Promise<ApprovalRecord[]> {
    await this.writeQueue;
    return [...this.records.values()]
      .filter((record) => taskId === undefined || record.taskId === taskId)
      .map((record) => structuredClone(record));
  }

  async transition(
    id: string,
    allowed: ApprovalStatus[],
    update: (record: ApprovalRecord) => ApprovalRecord
  ): Promise<ApprovalRecord> {
    return this.write(() => {
      const current = this.records.get(id);
      if (!current) throw new SecurityError("Approval request was not found.", "APPROVAL_NOT_FOUND");
      if (!allowed.includes(current.status)) {
        if (current.status === "consumed") throw new SecurityError("Approval has already been consumed.", "APPROVAL_ALREADY_USED");
        throw new SecurityError(`Approval cannot transition from '${current.status}'.`, "APPROVAL_INVALID_TRANSITION");
      }
      const next = update(structuredClone(current));
      this.records.set(id, structuredClone(next));
      return structuredClone(next);
    });
  }

  private async write<T>(operation: () => T): Promise<T> {
    let release!: () => void;
    const previous = this.writeQueue;
    this.writeQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return operation();
    } finally {
      release();
    }
  }
}

export class ApprovalService {
  constructor(
    private readonly repository = new InMemoryApprovalRepository(),
    private readonly now: () => Date = () => new Date(),
    private readonly maximumTtlMs = 60 * 60 * 1000
  ) {}

  async request(actionInput: ToolAction, ttlMs = 5 * 60 * 1000): Promise<ApprovalRecord> {
    const action = ToolActionSchema.parse(actionInput);
    if (!Number.isInteger(ttlMs) || ttlMs < 1_000 || ttlMs > this.maximumTtlMs) {
      throw new Error("Approval TTL must be between 1 second and the configured maximum.");
    }
    const requestedAt = this.now();
    return this.repository.create({
      id: randomUUID(),
      taskId: action.taskId,
      agentId: action.agentId,
      toolId: action.toolId,
      capability: action.capability,
      actionDigest: digestToolAction(action),
      status: "pending",
      requestedAt: requestedAt.toISOString(),
      expiresAt: new Date(requestedAt.getTime() + ttlMs).toISOString(),
      decidedAt: null,
      decidedBy: null,
      consumedAt: null,
      reason: null,
      version: 1
    });
  }

  async approve(id: string, actorId: string, reason: string | null = null): Promise<ApprovalRecord> {
    return this.decide(id, "approved", actorId, reason);
  }

  async reject(id: string, actorId: string, reason: string | null = null): Promise<ApprovalRecord> {
    return this.decide(id, "rejected", actorId, reason);
  }

  async cancel(id: string, actorId: string, reason: string | null = null): Promise<ApprovalRecord> {
    if (!actorId.trim()) throw new Error("Actor ID is required.");
    return this.repository.transition(id, ["pending", "approved"], (record) => {
      if (Date.parse(record.expiresAt) <= this.now().getTime()) {
        return { ...record, status: "expired", version: record.version + 1 };
      }
      return {
        ...record,
        status: "cancelled",
        decidedAt: this.now().toISOString(),
        decidedBy: actorId,
        reason,
        version: record.version + 1
      };
    });
  }

  async consume(id: string, actionInput: ToolAction): Promise<ApprovalRecord> {
    const action = ToolActionSchema.parse(actionInput);
    const digest = digestToolAction(action);
    const result = await this.repository.transition(id, ["approved"], (record) => {
      if (Date.parse(record.expiresAt) <= this.now().getTime()) {
        return { ...record, status: "expired", version: record.version + 1 };
      }
      if (record.actionDigest !== digest ||
          record.taskId !== action.taskId ||
          record.agentId !== action.agentId ||
          record.toolId !== action.toolId ||
          record.capability !== action.capability) {
        throw new SecurityError("Approval does not match this exact task, agent, tool, capability, and argument payload.", "APPROVAL_MISMATCH");
      }
      return { ...record, status: "consumed", consumedAt: this.now().toISOString(), version: record.version + 1 };
    });
    if (result.status === "expired") throw new SecurityError("Approval has expired.", "APPROVAL_EXPIRED");
    return result;
  }

  async get(id: string): Promise<ApprovalRecord | null> {
    const record = await this.repository.get(id);
    if (!record || (record.status !== "pending" && record.status !== "approved") ||
        Date.parse(record.expiresAt) > this.now().getTime()) return record;
    return this.repository.transition(id, [record.status], (current) => ({
      ...current,
      status: "expired",
      version: current.version + 1
    }));
  }

  async list(taskId?: string): Promise<ApprovalRecord[]> {
    const records = await this.repository.list(taskId);
    const results: ApprovalRecord[] = [];
    for (const record of records) results.push((await this.get(record.id)) ?? record);
    return results;
  }

  private async decide(
    id: string,
    status: "approved" | "rejected",
    actorId: string,
    reason: string | null
  ): Promise<ApprovalRecord> {
    if (!actorId.trim()) throw new Error("Actor ID is required.");
    return this.repository.transition(id, ["pending"], (record) => {
      if (Date.parse(record.expiresAt) <= this.now().getTime()) {
        return { ...record, status: "expired", version: record.version + 1 };
      }
      return {
        ...record,
        status,
        decidedAt: this.now().toISOString(),
        decidedBy: actorId,
        reason,
        version: record.version + 1
      };
    });
  }
}
