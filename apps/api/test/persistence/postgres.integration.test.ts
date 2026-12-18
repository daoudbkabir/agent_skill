import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { migrate } from "../../src/modules/persistence/migrate.js";
import { PostgresApprovalRepository } from "../../src/modules/persistence/postgres-approval-repository.js";
import { PostgresCapabilityGrantRepository } from "../../src/modules/persistence/postgres-capability-grant-repository.js";
import { ApprovalService } from "../../src/modules/security/approvals.js";
import { CapabilityPolicy } from "../../src/modules/security/capabilities.js";
import type { ToolAction } from "../../src/modules/security/types.js";

const connectionString = process.env.TEST_DATABASE_URL;

test("PostgreSQL persists capability grants across repository instances and enforces revocation", { skip: !connectionString }, async () => {
  const poolA = new Pool({ connectionString });
  const poolB = new Pool({ connectionString });
  const taskId = `integration-${randomUUID()}`;
  try {
    await migrate(poolA);
    await migrate(poolB); // Idempotent when multiple API instances start together.
    const policyA = new CapabilityPolicy(new PostgresCapabilityGrantRepository(poolA));
    const policyB = new CapabilityPolicy(new PostgresCapabilityGrantRepository(poolB));
    const grant = await policyA.grant({
      taskId, agentId: "agent-integration", capability: "filesystem.read", grantedBy: "integration-test"
    });
    assert.equal((await policyB.list(taskId, "agent-integration")).length, 1);
    const action: ToolAction = {
      taskId, agentId: "agent-integration", toolId: "file.read", capability: "filesystem.read", arguments: {}
    };
    await policyB.assertAllowed(action);
    assert.equal(await policyA.revoke(taskId, "agent-integration", "filesystem.read"), true);
    await assert.rejects(() => policyB.assertAllowed(action), /does not hold the required task-scoped capability/);
    assert.equal(grant.taskId, taskId);
  } finally {
    await poolA.query("DELETE FROM agent_capability_grants WHERE task_id = $1", [taskId]).catch(() => undefined);
    await poolA.end(); await poolB.end();
  }
});

test("PostgreSQL row locks allow only one approval consumption across independent pools", { skip: !connectionString }, async () => {
  const poolA = new Pool({ connectionString, max: 2 });
  const poolB = new Pool({ connectionString, max: 2 });
  const taskId = `integration-${randomUUID()}`;
  try {
    await migrate(poolA);
    const serviceA = new ApprovalService(new PostgresApprovalRepository(poolA));
    const serviceB = new ApprovalService(new PostgresApprovalRepository(poolB));
    const action: ToolAction = {
      taskId, agentId: "agent-integration", toolId: "file.write", capability: "filesystem.write",
      arguments: { resource: randomUUID(), operation: "create" }
    };
    const approval = await serviceA.request(action);
    await serviceA.approve(approval.id, "integration-human");
    const outcomes = await Promise.allSettled([
      serviceA.consume(approval.id, action),
      serviceB.consume(approval.id, action)
    ]);
    assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
    assert.equal((await serviceA.get(approval.id))?.status, "consumed");
  } finally {
    await poolA.query("DELETE FROM agent_approvals WHERE task_id = $1", [taskId]).catch(() => undefined);
    await poolA.end(); await poolB.end();
  }
});
