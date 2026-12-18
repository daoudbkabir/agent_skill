import { Pool } from "pg";
import { config } from "../../config.js";

export const INITIAL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_tasks (
  id TEXT PRIMARY KEY, status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  version INTEGER NOT NULL CHECK (version >= 0), created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
  record JSONB NOT NULL, CONSTRAINT agent_tasks_record_id_matches CHECK (record->>'id' = id),
  CONSTRAINT agent_tasks_record_version_matches CHECK ((record->>'version')::integer = version)
);
CREATE INDEX IF NOT EXISTS agent_tasks_created_at_idx ON agent_tasks (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS agent_tasks_status_created_at_idx ON agent_tasks (status, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_approvals (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, agent_id TEXT NOT NULL, tool_id TEXT NOT NULL,
  capability TEXT NOT NULL, action_digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired','cancelled','consumed')),
  requested_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL, record JSONB NOT NULL,
  CONSTRAINT agent_approvals_record_id_matches CHECK (record->>'id' = id),
  CONSTRAINT agent_approvals_record_status_matches CHECK (record->>'status' = status)
);
CREATE INDEX IF NOT EXISTS agent_approvals_task_requested_idx ON agent_approvals (task_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS agent_approvals_action_digest_idx ON agent_approvals (action_digest, status, expires_at DESC);
CREATE INDEX IF NOT EXISTS agent_approvals_expiry_idx ON agent_approvals (expires_at) WHERE status IN ('pending','approved');

CREATE TABLE IF NOT EXISTS agent_audit_events (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, agent_id TEXT NOT NULL, outcome TEXT NOT NULL,
  at TIMESTAMPTZ NOT NULL, record JSONB NOT NULL,
  CONSTRAINT agent_audit_events_record_id_matches CHECK (record->>'id' = id)
);
CREATE INDEX IF NOT EXISTS agent_audit_events_task_at_idx ON agent_audit_events (task_id, at ASC, id ASC);
CREATE INDEX IF NOT EXISTS agent_audit_events_agent_at_idx ON agent_audit_events (agent_id, at ASC, id ASC);

CREATE TABLE IF NOT EXISTS agent_capability_grants (
  task_id TEXT NOT NULL, agent_id TEXT NOT NULL, capability TEXT NOT NULL,
  granted_by TEXT NOT NULL, granted_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ,
  record JSONB NOT NULL,
  PRIMARY KEY (task_id, agent_id, capability),
  CONSTRAINT agent_capability_grants_record_matches CHECK (
    record->>'taskId' = task_id AND record->>'agentId' = agent_id AND record->>'capability' = capability
  )
);
CREATE INDEX IF NOT EXISTS agent_capability_grants_expiry_idx ON agent_capability_grants (expires_at)
  WHERE expires_at IS NOT NULL;
`;

export async function migrate(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(731904281)");
    await client.query(`CREATE TABLE IF NOT EXISTS agent_schema_migrations (
      version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const applied = await client.query("SELECT version FROM agent_schema_migrations WHERE version = 1");
    if (applied.rowCount === 0) {
      // Idempotent DDL also upgrades databases created by the earlier unversioned migration.
      await client.query(INITIAL_SCHEMA_SQL);
      await client.query("INSERT INTO agent_schema_migrations (version, name) VALUES (1, 'initial_persistence_schema')");
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  if (!config.DATABASE_URL) throw new Error("DATABASE_URL is required to run database migrations.");
  const pool = new Pool({ connectionString: config.DATABASE_URL, max: 2 });
  try { await migrate(pool); process.stdout.write("Database migrations are up to date.\\n"); }
  finally { await pool.end(); }
}
if (import.meta.url === `file://${process.argv[1]}`) await main();
