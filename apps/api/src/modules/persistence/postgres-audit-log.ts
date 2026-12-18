import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { AuditLog, AuditRecord } from "../security/types.js";

export class PostgresAuditLog implements AuditLog {
  constructor(private readonly pool: Pool) {}

  async append(input: Omit<AuditRecord, "id" | "at"> & { at?: string }): Promise<AuditRecord> {
    const record: AuditRecord = { ...input, id: randomUUID(), at: input.at ?? new Date().toISOString() };
    await this.pool.query(
      "INSERT INTO agent_audit_events (id, task_id, agent_id, outcome, at, record) VALUES ($1,$2,$3,$4,$5,$6::jsonb)",
      [record.id, record.taskId, record.agentId, record.outcome, record.at, JSON.stringify(record)]
    );
    return structuredClone(record);
  }

  async list(filters: { taskId?: string; agentId?: string } = {}): Promise<AuditRecord[]> {
    const clauses: string[] = [];
    const values: string[] = [];
    if (filters.taskId !== undefined) { values.push(filters.taskId); clauses.push(`task_id = $${values.length}`); }
    if (filters.agentId !== undefined) { values.push(filters.agentId); clauses.push(`agent_id = $${values.length}`); }
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    const result = await this.pool.query<{ record: AuditRecord }>(
      `SELECT record FROM agent_audit_events${where} ORDER BY at ASC, id ASC`, values
    );
    return result.rows.map((row) => typeof row.record === "string" ? JSON.parse(row.record) as AuditRecord : structuredClone(row.record));
  }
}
