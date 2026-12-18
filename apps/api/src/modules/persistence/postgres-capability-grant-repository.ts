import type { Pool } from "pg";
import type { CapabilityGrant, CapabilityGrantRepository } from "../security/types.js";

interface CapabilityGrantRow { record: CapabilityGrant | string; }

function parseRecord(row: CapabilityGrantRow): CapabilityGrant {
  return typeof row.record === "string" ? JSON.parse(row.record) as CapabilityGrant : structuredClone(row.record);
}

export class PostgresCapabilityGrantRepository implements CapabilityGrantRepository {
  constructor(private readonly pool: Pool) {}

  async grant(record: CapabilityGrant): Promise<CapabilityGrant> {
    await this.pool.query(
      `INSERT INTO agent_capability_grants (task_id, agent_id, capability, granted_by, granted_at, expires_at, record)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
       ON CONFLICT (task_id, agent_id, capability) DO UPDATE
       SET granted_by=EXCLUDED.granted_by, granted_at=EXCLUDED.granted_at,
           expires_at=EXCLUDED.expires_at, record=EXCLUDED.record`,
      [record.taskId, record.agentId, record.capability, record.grantedBy, record.grantedAt, record.expiresAt, JSON.stringify(record)]
    );
    return structuredClone(record);
  }

  async revoke(taskId: string, agentId: string, capability: string): Promise<boolean> {
    const result = await this.pool.query(
      "DELETE FROM agent_capability_grants WHERE task_id=$1 AND agent_id=$2 AND capability=$3",
      [taskId, agentId, capability]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async get(taskId: string, agentId: string, capability: string): Promise<CapabilityGrant | null> {
    const result = await this.pool.query<CapabilityGrantRow>(
      "SELECT record FROM agent_capability_grants WHERE task_id=$1 AND agent_id=$2 AND capability=$3",
      [taskId, agentId, capability]
    );
    return result.rows[0] ? parseRecord(result.rows[0]) : null;
  }

  async list(taskId: string, agentId: string): Promise<CapabilityGrant[]> {
    const result = await this.pool.query<CapabilityGrantRow>(
      "SELECT record FROM agent_capability_grants WHERE task_id=$1 AND agent_id=$2 ORDER BY granted_at DESC, capability ASC",
      [taskId, agentId]
    );
    return result.rows.map(parseRecord);
  }
}
