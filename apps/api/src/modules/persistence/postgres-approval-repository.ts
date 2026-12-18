import type { Pool, PoolClient } from "pg";
import { SecurityError, type ApprovalRecord, type ApprovalRepository, type ApprovalStatus } from "../security/types.js";

function recordFromRow(row: { record: ApprovalRecord | string }): ApprovalRecord {
  return typeof row.record === "string" ? JSON.parse(row.record) as ApprovalRecord : structuredClone(row.record);
}

export class PostgresApprovalRepository implements ApprovalRepository {
  constructor(private readonly pool: Pool) {}

  async create(record: ApprovalRecord): Promise<ApprovalRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      // Serialize duplicate-action checks across API replicas.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [record.actionDigest]);
      const existing = await client.query<{ record: ApprovalRecord }>(
        "SELECT record FROM agent_approvals WHERE action_digest = $1 AND status IN ('pending', 'approved') AND expires_at > $2 ORDER BY requested_at DESC LIMIT 1",
        [record.actionDigest, record.requestedAt]
      );
      if (existing.rows[0]) {
        await client.query("COMMIT");
        return recordFromRow(existing.rows[0]);
      }
      await client.query(
        "INSERT INTO agent_approvals (id, task_id, agent_id, tool_id, capability, action_digest, status, requested_at, expires_at, record) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)",
        [record.id, record.taskId, record.agentId, record.toolId, record.capability, record.actionDigest, record.status, record.requestedAt, record.expiresAt, JSON.stringify(record)]
      );
      await client.query("COMMIT");
      return structuredClone(record);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if ((error as { code?: string }).code === "23505") throw new Error("Approval ID already exists.");
      throw error;
    } finally {
      client.release();
    }
  }

  async get(id: string): Promise<ApprovalRecord | null> {
    const result = await this.pool.query<{ record: ApprovalRecord }>("SELECT record FROM agent_approvals WHERE id = $1", [id]);
    return result.rows[0] ? recordFromRow(result.rows[0]) : null;
  }

  async list(taskId?: string): Promise<ApprovalRecord[]> {
    const result = taskId === undefined
      ? await this.pool.query<{ record: ApprovalRecord }>("SELECT record FROM agent_approvals ORDER BY requested_at DESC, id")
      : await this.pool.query<{ record: ApprovalRecord }>("SELECT record FROM agent_approvals WHERE task_id = $1 ORDER BY requested_at DESC, id", [taskId]);
    return result.rows.map(recordFromRow);
  }

  async transition(id: string, allowed: ApprovalStatus[], update: (record: ApprovalRecord) => ApprovalRecord): Promise<ApprovalRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const selected = await client.query<{ record: ApprovalRecord }>("SELECT record FROM agent_approvals WHERE id = $1 FOR UPDATE", [id]);
      if (!selected.rows[0]) throw new SecurityError("Approval request was not found.", "APPROVAL_NOT_FOUND");
      const current = recordFromRow(selected.rows[0]);
      if (!allowed.includes(current.status)) {
        if (current.status === "consumed") throw new SecurityError("Approval has already been consumed.", "APPROVAL_ALREADY_USED");
        throw new SecurityError(`Approval cannot transition from '${current.status}'.`, "APPROVAL_INVALID_TRANSITION");
      }
      const next = update(current);
      await client.query(
        "UPDATE agent_approvals SET status=$2, expires_at=$3, record=$4::jsonb WHERE id=$1",
        [id, next.status, next.expiresAt, JSON.stringify(next)]
      );
      await client.query("COMMIT");
      return structuredClone(next);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
