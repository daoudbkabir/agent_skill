import { test } from "node:test";
import assert from "node:assert/strict";
import type { Pool, PoolClient } from "pg";
import { PostgresApprovalRepository } from "../../src/modules/persistence/postgres-approval-repository.js";
import { PostgresAuditLog } from "../../src/modules/persistence/postgres-audit-log.js";
import { INITIAL_SCHEMA_SQL } from "../../src/modules/persistence/migrate.js";
import { SecurityError, type ApprovalRecord } from "../../src/modules/security/types.js";

function approval(): ApprovalRecord {
  return {
    id: "approval-1", taskId: "task-1", agentId: "agent-1", toolId: "file.write",
    capability: "filesystem.write", actionDigest: "digest-1", status: "pending",
    requestedAt: "2026-12-18T00:00:00.000Z", expiresAt: "2026-12-18T00:05:00.000Z",
    decidedAt: null, decidedBy: null, consumedAt: null, reason: null, version: 1
  };
}

function fakeApprovalPool(initial: ApprovalRecord[] = []): Pool {
  const rows = new Map(initial.map((record) => [record.id, structuredClone(record)]));
  const query = async (sql: string, values: unknown[] = []) => {
    if (sql.startsWith("INSERT INTO agent_approvals")) {
      const record = JSON.parse(String(values[9])) as ApprovalRecord;
      if (rows.has(record.id)) throw Object.assign(new Error("duplicate"), { code: "23505" });
      rows.set(record.id, record); return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT record FROM agent_approvals WHERE id = $1")) {
      const record = rows.get(String(values[0]));
      return { rows: record ? [{ record: structuredClone(record) }] : [], rowCount: record ? 1 : 0 };
    }
    if (sql.startsWith("SELECT record FROM agent_approvals WHERE action_digest")) {
      const record = [...rows.values()].find((item) => item.actionDigest === values[0] &&
        (item.status === "pending" || item.status === "approved") && Date.parse(item.expiresAt) > Date.parse(String(values[1])));
      return { rows: record ? [{ record: structuredClone(record) }] : [], rowCount: record ? 1 : 0 };
    }
    if (sql.startsWith("SELECT record FROM agent_approvals ORDER")) return { rows: [...rows.values()].map((record) => ({ record: structuredClone(record) })), rowCount: rows.size };
    if (sql.startsWith("SELECT record FROM agent_approvals WHERE task_id")) {
      const found = [...rows.values()].filter((record) => record.taskId === values[0]);
      return { rows: found.map((record) => ({ record: structuredClone(record) })), rowCount: found.length };
    }
    if (sql.startsWith("UPDATE agent_approvals")) {
      const record = JSON.parse(String(values[3])) as ApprovalRecord; rows.set(record.id, record); return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const client = {
    query: async (sql: string, values?: unknown[]) => {
      if (sql.includes("SELECT record FROM agent_approvals WHERE id = $1 FOR UPDATE")) {
        const record = rows.get(String(values?.[0]));
        return { rows: record ? [{ record: structuredClone(record) }] : [], rowCount: record ? 1 : 0 };
      }
      return query(sql, values);
    },
    release: () => undefined
  };
  return { query, connect: async () => client } as unknown as Pool;
}

test("PostgreSQL approval repository persists records and serializes state transitions", async () => {
  const repository = new PostgresApprovalRepository(fakeApprovalPool());
  const record = approval();
  assert.deepEqual(await repository.create(record), record);
  const updated = await repository.transition(record.id, ["pending"], (current) => ({
    ...current, status: "approved", decidedAt: "2026-12-18T00:01:00.000Z", decidedBy: "owner", version: 2
  }));
  assert.equal(updated.status, "approved");
  assert.equal((await repository.get(record.id))?.version, 2);
  assert.equal((await repository.list("task-1")).length, 1);
});

test("PostgreSQL approval repository rejects missing and invalid transitions", async () => {
  const repository = new PostgresApprovalRepository(fakeApprovalPool());
  await assert.rejects(() => repository.transition("missing", ["pending"], (record) => record),
    (error: unknown) => error instanceof SecurityError && error.code === "APPROVAL_NOT_FOUND");
  const record = approval(); record.status = "consumed";
  const consumedRepository = new PostgresApprovalRepository(fakeApprovalPool([record]));
  await assert.rejects(() => consumedRepository.transition(record.id, ["approved"], (item) => item),
    (error: unknown) => error instanceof SecurityError && error.code === "APPROVAL_ALREADY_USED");
});

test("PostgreSQL audit log appends and filters structured events without raw arguments", async () => {
  const stored: Array<{ record: unknown }> = [];
  const pool = {
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.startsWith("INSERT INTO agent_audit_events")) {
        stored.push({ record: JSON.parse(String(values[5])) }); return { rows: [], rowCount: 1 };
      }
      return { rows: stored.filter(({ record }) => {
        const item = record as { taskId: string; agentId: string };
        return (values.length < 1 || item.taskId === values[0]) &&
          (values.length < 2 || item.agentId === values[1]);
      }), rowCount: stored.length };
    }
  } as unknown as Pool;
  const audit = new PostgresAuditLog(pool);
  const record = await audit.append({
    taskId: "task-1", agentId: "agent-1", toolId: "file.write", capability: "filesystem.write",
    actionDigest: "digest-only", outcome: "executed", actorId: "owner", approvalId: null, detail: null
  });
  assert.equal(record.taskId, "task-1");
  assert.equal((await audit.list({ taskId: "task-1", agentId: "agent-1" })).length, 1);
  assert.equal(JSON.stringify(stored).includes("raw tool args"), false);
});

test("schema defines durable approval and append-only audit tables with lookup indexes", () => {
  assert.match(INITIAL_SCHEMA_SQL, /CREATE TABLE IF NOT EXISTS agent_approvals/);
  assert.match(INITIAL_SCHEMA_SQL, /CREATE TABLE IF NOT EXISTS agent_audit_events/);\n  assert.match(INITIAL_SCHEMA_SQL, /CREATE TABLE IF NOT EXISTS agent_capability_grants/);
  assert.match(INITIAL_SCHEMA_SQL, /agent_approvals_action_digest_idx/);
  assert.match(INITIAL_SCHEMA_SQL, /agent_audit_events_task_at_idx/);\n  assert.match(INITIAL_SCHEMA_SQL, /agent_capability_grants_expiry_idx/);
});
