import { Pool } from "pg";
import { config } from "../../config.js";

export const INITIAL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_tasks (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  version INTEGER NOT NULL CHECK (version >= 0),
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  record JSONB NOT NULL,
  CONSTRAINT agent_tasks_record_id_matches CHECK (record->>'id' = id),
  CONSTRAINT agent_tasks_record_version_matches CHECK ((record->>'version')::integer = version)
);
CREATE INDEX IF NOT EXISTS agent_tasks_created_at_idx
  ON agent_tasks (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS agent_tasks_status_created_at_idx
  ON agent_tasks (status, created_at DESC);
`;

export async function migrate(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(INITIAL_SCHEMA_SQL);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  if (!config.DATABASE_URL) {
    throw new Error("DATABASE_URL is required to run database migrations.");
  }
  const pool = new Pool({ connectionString: config.DATABASE_URL, max: 2 });
  try {
    await migrate(pool);
    process.stdout.write("Database schema is up to date.\n");
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
