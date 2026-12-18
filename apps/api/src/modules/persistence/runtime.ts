import { Pool } from "pg";
import { InMemoryTaskRepository, type TaskRepository } from "../tasks/repository.js";
import { PostgresTaskRepository } from "./postgres-task-repository.js";

export type PersistenceMode = "memory" | "postgresql" | "custom";

export interface TaskPersistence {
  repository: TaskRepository;
  mode: PersistenceMode;
  close(): Promise<void>;
}

/**
 * Select the task repository once during API startup.
 * A configured database must be reachable and migrated; never silently fall
 * back to memory when durable storage was explicitly requested.
 */
export async function createTaskPersistence(databaseUrl?: string): Promise<TaskPersistence> {
  if (!databaseUrl) {
    return {
      repository: new InMemoryTaskRepository(),
      mode: "memory",
      close: async () => undefined
    };
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 10,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 15_000
  });

  try {
    await pool.query("SELECT 1");
    const schema = await pool.query("SELECT to_regclass('public.agent_tasks') AS table_name");
    if (!schema.rows[0]?.table_name) {
      throw new Error("PostgreSQL is reachable, but agent_tasks is missing. Run the API db:migrate command before starting the server.");
    }
    return {
      repository: new PostgresTaskRepository(pool),
      mode: "postgresql",
      close: async () => { await pool.end(); }
    };
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
}
