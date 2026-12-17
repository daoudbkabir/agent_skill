import { Pool, type PoolClient, type QueryResultRow } from "pg";
import {
  TaskConflictError,
  TaskNotFoundError,
  type TaskRepository
} from "../tasks/repository.js";
import type { TaskRecord } from "../tasks/types.js";

interface TaskRow extends QueryResultRow { record: TaskRecord }

const TASK_COLUMNS = `id, status, version, created_at, updated_at, record`;

function cloneTask(task: TaskRecord): TaskRecord {
  return structuredClone(task);
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    (error as { code?: unknown }).code === "23505";
}

/**
 * PostgreSQL-backed task repository.
 * Mutations use SELECT FOR UPDATE so the version increment and record update
 * are serialized across API processes, not merely within one Node.js process.
 */
export class PostgresTaskRepository implements TaskRepository {
  constructor(private readonly pool: Pool) {}

  async create(task: TaskRecord): Promise<TaskRecord> {
    try {
      await this.pool.query(
        `INSERT INTO agent_tasks (${TASK_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [task.id, task.status, task.version, task.createdAt, task.updatedAt, JSON.stringify(task)]
      );
      return cloneTask(task);
    } catch (error) {
      if (isUniqueViolation(error)) throw new TaskConflictError(`Task already exists: ${task.id}`);
      throw error;
    }
  }

  async get(taskId: string): Promise<TaskRecord | null> {
    const result = await this.pool.query<TaskRow>(
      "SELECT record FROM agent_tasks WHERE id = $1",
      [taskId]
    );
    return result.rows[0] ? cloneTask(result.rows[0].record) : null;
  }

  async list(limit = 50): Promise<TaskRecord[]> {
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 100));
    const result = await this.pool.query<TaskRow>(
      "SELECT record FROM agent_tasks ORDER BY created_at DESC, id DESC LIMIT $1",
      [safeLimit]
    );
    return result.rows.map((row) => cloneTask(row.record));
  }

  async update(taskId: string, mutate: (current: TaskRecord) => TaskRecord): Promise<TaskRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const current = await this.selectForUpdate(client, taskId);
      if (!current) throw new TaskNotFoundError(taskId);

      const next = mutate(cloneTask(current));
      if (next.id !== current.id) throw new TaskConflictError("Task identity cannot be changed.");
      next.version = current.version + 1;
      next.updatedAt = new Date().toISOString();

      await client.query(
        `UPDATE agent_tasks
         SET status = $2, version = $3, updated_at = $4, record = $5::jsonb
         WHERE id = $1`,
        [taskId, next.status, next.version, next.updatedAt, JSON.stringify(next)]
      );
      await client.query("COMMIT");
      return cloneTask(next);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  private async selectForUpdate(client: PoolClient, taskId: string): Promise<TaskRecord | null> {
    const result = await client.query<TaskRow>(
      "SELECT record FROM agent_tasks WHERE id = $1 FOR UPDATE",
      [taskId]
    );
    return result.rows[0] ? result.rows[0].record : null;
  }
}
