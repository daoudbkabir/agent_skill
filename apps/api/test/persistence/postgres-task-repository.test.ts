import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool } from "pg";
import { PostgresTaskRepository } from "../../src/modules/persistence/postgres-task-repository.js";
import { INITIAL_SCHEMA_SQL } from "../../src/modules/persistence/migrate.js";
import { TaskNotFoundError } from "../../src/modules/tasks/repository.js";
import type { TaskRecord } from "../../src/modules/tasks/types.js";

function createTask(): TaskRecord {
  return {
    id: "task-pg-1",
    prompt: "Persist this task",
    status: "queued",
    maxParallelAgents: 1,
    version: 0,
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    agents: [{
      id: "researcher",
      instruction: "Research",
      status: "pending",
      output: null,
      error: null,
      startedAt: null,
      finishedAt: null
    }],
    sharedContext: { topic: "persistence" },
    events: [{ id: "event-1", type: "task.created", at: "2026-12-18T00:00:00.000Z", message: "Task queued." }]
  };
}

function fakePool(): Pool {
  const records = new Map<string, TaskRecord>();
  const query = async (sql: string, values: unknown[] = []) => {
    if (sql.startsWith("INSERT INTO agent_tasks")) {
      const id = String(values[0]);
      if (records.has(id)) throw Object.assign(new Error("duplicate"), { code: "23505" });
      records.set(id, JSON.parse(String(values[5])) as TaskRecord);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("SELECT record FROM agent_tasks WHERE id = $1")) {
      const record = records.get(String(values[0]));
      return { rows: record ? [{ record: structuredClone(record) }] : [], rowCount: record ? 1 : 0 };
    }
    if (sql.includes("SELECT record FROM agent_tasks ORDER BY")) {
      const limit = Number(values[0]);
      return {
        rows: [...records.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, limit).map((record) => ({ record: structuredClone(record) })),
        rowCount: records.size
      };
    }
    if (sql.startsWith("UPDATE agent_tasks")) {
      records.set(String(values[0]), JSON.parse(String(values[4])) as TaskRecord);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      if (sql.includes("SELECT record FROM agent_tasks WHERE id = $1 FOR UPDATE")) {
        const record = records.get(String(values?.[0]));
        return { rows: record ? [{ record: structuredClone(record) }] : [], rowCount: record ? 1 : 0 };
      }
      return query(sql, values);
    },
    release: () => undefined
  };
  return { query, connect: async () => client } as unknown as Pool;
}

test("PostgreSQL task repository creates, reads, lists, and isolates returned records", async () => {
  const repository = new PostgresTaskRepository(fakePool());
  const task = createTask();
  await repository.create(task);

  const loaded = await repository.get(task.id);
  assert.deepEqual(loaded, task);
  loaded!.sharedContext.topic = "mutated outside";
  assert.equal((await repository.get(task.id))?.sharedContext.topic, "persistence");
  assert.equal((await repository.list(10)).length, 1);
});

test("PostgreSQL task repository serializes mutations and increments versions", async () => {
  const repository = new PostgresTaskRepository(fakePool());
  const task = createTask();
  await repository.create(task);

  const updated = await repository.update(task.id, (current) => ({
    ...current,
    status: "running",
    events: [...current.events, {
      id: "event-2",
      type: "task.started",
      at: "2026-12-18T00:01:00.000Z",
      message: "Started."
    }]
  }));
  assert.equal(updated.status, "running");
  assert.equal(updated.version, 1);
  assert.equal((await repository.get(task.id))?.version, 1);
});

test("PostgreSQL task repository maps duplicate and missing task errors", async () => {
  const repository = new PostgresTaskRepository(fakePool());
  const task = createTask();
  await repository.create(task);
  await assert.rejects(() => repository.create(task), /Task already exists/);
  await assert.rejects(() => repository.update("missing", (current) => current), TaskNotFoundError);
});

test("PostgreSQL initial schema constrains task identity and indexes query fields", () => {
  assert.match(INITIAL_SCHEMA_SQL, /record->>'id' = id/);
  assert.match(INITIAL_SCHEMA_SQL, /record->>'version'/);
  assert.match(INITIAL_SCHEMA_SQL, /agent_tasks_status_created_at_idx/);
});
