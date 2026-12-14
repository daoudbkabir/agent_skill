import { randomUUID } from "node:crypto";
import type { AuditRecord } from "./types.js";

export class InMemoryAuditLog {
  private readonly records: AuditRecord[] = [];
  private writeQueue: Promise<void> = Promise.resolve();

  async append(input: Omit<AuditRecord, "id" | "at"> & { at?: string }): Promise<AuditRecord> {
    let release!: () => void;
    const previous = this.writeQueue;
    this.writeQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const record: AuditRecord = {
        ...input,
        id: randomUUID(),
        at: input.at ?? new Date().toISOString()
      };
      this.records.push(structuredClone(record));
      return structuredClone(record);
    } finally {
      release();
    }
  }

  async list(filters: { taskId?: string; agentId?: string } = {}): Promise<AuditRecord[]> {
    await this.writeQueue;
    return this.records
      .filter((record) =>
        (filters.taskId === undefined || record.taskId === filters.taskId) &&
        (filters.agentId === undefined || record.agentId === filters.agentId)
      )
      .map((record) => structuredClone(record));
  }
}
