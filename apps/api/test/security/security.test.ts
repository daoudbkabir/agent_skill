import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ApprovalRequiredError,
  ApprovalService,
  CapabilityPolicy,
  InMemoryApprovalRepository,
  InMemoryAuditLog,
  SecureToolExecutor,
  SecurityError,
  type ToolAction
} from "../../src/modules/security/index.js";

const action: ToolAction = {
  taskId: "task-1",
  agentId: "agent-1",
  toolId: "file.write",
  capability: "filesystem.write",
  arguments: { path: "notes/report.txt", content: "approved content" }
};

async function setup(now: () => Date = () => new Date()) {
  const capabilities = new CapabilityPolicy(undefined, now);
  await capabilities.grant({
    taskId: "task-1",
    agentId: "agent-1",
    capability: "filesystem.write",
    grantedBy: "policy-engine"
  });
  const approvals = new ApprovalService(new InMemoryApprovalRepository(), now);
  const audit = new InMemoryAuditLog();
  const executor = new SecureToolExecutor(capabilities, approvals, audit);
  return { capabilities, approvals, audit, executor };
}

test("blocks an ungranted capability and records a server-side audit event", async () => {
  const { executor, audit } = await setup();
  await assert.rejects(
    () => executor.execute({ action: { ...action, capability: "filesystem.read" }, actorId: "agent-1" }),
    (error: unknown) => error instanceof SecurityError && error.code === "CAPABILITY_DENIED"
  );
  const records = await audit.list({ taskId: "task-1" });
  assert.equal(records.length, 1);
  assert.equal(records[0]?.outcome, "blocked");
});

test("requires human approval before a sensitive tool action executes", async () => {
  const { executor, audit } = await setup();
  let executions = 0;
  executor.registerTool("file.write", async () => { executions += 1; return "written"; }, "filesystem.write");

  let approvalId = "";
  await assert.rejects(
    () => executor.execute({ action, actorId: "agent-1" }),
    (error: unknown) => {
      if (!(error instanceof ApprovalRequiredError)) return false;
      approvalId = error.approval.id;
      return error.code === "APPROVAL_REQUIRED" && error.approval.status === "pending";
    }
  );
  assert.equal(executions, 0);

  await executor.approve(approvalId, "human-owner", "Reviewed exact file change.");
  const result = await executor.execute({ action, actorId: "agent-1", approvalId });
  assert.equal(result, "written");
  assert.equal(executions, 1);

  const events = await audit.list({ taskId: "task-1" });
  assert.deepEqual(events.map((event) => event.outcome), ["approval_required", "approved", "approved", "executed"]);
});

test("rejects approvals bound to different arguments, agents, tasks, tools, or capabilities", async () => {
  const { approvals } = await setup();
  const record = await approvals.request(action);
  await approvals.approve(record.id, "human-owner");

  const changed = { ...action, arguments: { ...action.arguments, content: "changed after approval" } };
  await assert.rejects(
    () => approvals.consume(record.id, changed),
    (error: unknown) => error instanceof SecurityError && error.code === "APPROVAL_MISMATCH"
  );
  await assert.rejects(
    () => approvals.consume(record.id, { ...action, taskId: "task-2" }),
    (error: unknown) => error instanceof SecurityError && error.code === "APPROVAL_MISMATCH"
  );
  await assert.rejects(
    () => approvals.consume(record.id, { ...action, agentId: "agent-2" }),
    (error: unknown) => error instanceof SecurityError && error.code === "APPROVAL_MISMATCH"
  );
  await assert.rejects(
    () => approvals.consume(record.id, { ...action, toolId: "file.delete" }),
    (error: unknown) => error instanceof SecurityError && error.code === "APPROVAL_MISMATCH"
  );
  await assert.rejects(
    () => approvals.consume(record.id, { ...action, capability: "filesystem.read" }),
    (error: unknown) => error instanceof SecurityError && error.code === "APPROVAL_MISMATCH"
  );
  assert.equal((await approvals.get(record.id))?.status, "approved");
});

test("rejects a rejected approval and prevents execution", async () => {
  const { executor, approvals } = await setup();
  let executions = 0;
  executor.registerTool("file.write", async () => { executions += 1; }, "filesystem.write");
  const record = await approvals.request(action);
  await executor.reject(record.id, "human-owner", "Not authorized.");
  await assert.rejects(
    () => executor.execute({ action, actorId: "agent-1", approvalId: record.id }),
    (error: unknown) => error instanceof SecurityError && error.code === "APPROVAL_INVALID_TRANSITION"
  );
  assert.equal(executions, 0);
});

test("expires approvals and refuses execution after expiry", async () => {
  let clock = new Date("2026-12-15T00:00:00.000Z");
  const { approvals } = setup(() => clock);
  const record = await approvals.request(action, 1_000);
  await approvals.approve(record.id, "human-owner");
  clock = new Date("2026-12-15T00:00:02.000Z");
  assert.equal((await approvals.get(record.id))?.status, "expired");
  await assert.rejects(
    () => approvals.consume(record.id, action),
    (error: unknown) => error instanceof SecurityError && error.code === "APPROVAL_INVALID_TRANSITION"
  );
});

test("allows an approval to be consumed only once under concurrent execution attempts", async () => {
  const { executor, approvals } = await setup();
  let executions = 0;
  executor.registerTool("file.write", async () => {
    executions += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return "ok";
  }, "filesystem.write");
  const record = await approvals.request(action);
  await executor.approve(record.id, "human-owner");
  const attempts = await Promise.allSettled([
    executor.execute({ action, actorId: "agent-1", approvalId: record.id }),
    executor.execute({ action, actorId: "agent-1", approvalId: record.id })
  ]);
  assert.equal(attempts.filter((attempt) => attempt.status === "fulfilled").length, 1);
  assert.equal(executions, 1);
  assert.equal((await approvals.get(record.id))?.status, "consumed");
});

test("coalesces concurrent duplicate approval requests for the same exact action", async () => {
  const { approvals } = await setup();
  const [first, second] = await Promise.all([
    approvals.request(action),
    approvals.request({ ...action, arguments: { content: "approved content", path: "notes/report.txt" } })
  ]);
  assert.equal(first.id, second.id);
  assert.equal((await approvals.list("task-1")).length, 1);
});

test("cancels an approved but unused approval and prevents later consumption", async () => {
  const { approvals } = await setup();
  const record = await approvals.request(action);
  await approvals.approve(record.id, "human-owner");
  const cancelled = await approvals.cancel(record.id, "human-owner", "User withdrew request.");
  assert.equal(cancelled.status, "cancelled");
  await assert.rejects(
    () => approvals.consume(record.id, action),
    (error: unknown) => error instanceof SecurityError && error.code === "APPROVAL_INVALID_TRANSITION"
  );
});

test("prevents one task or agent from using another task's capability grant", async () => {
  const { capabilities } = await setup();
  await assert.rejects(
    () => capabilities.assertAllowed({ ...action, taskId: "different-task" }),
    (error: unknown) => error instanceof SecurityError && error.code === "CAPABILITY_DENIED"
  );
  await assert.rejects(
    () => capabilities.assertAllowed({ ...action, agentId: "different-agent" }),
    (error: unknown) => error instanceof SecurityError && error.code === "CAPABILITY_DENIED"
  );
});

test("prevents capability escalation and enforces grant expiry", async () => {
  let clock = new Date("2026-12-15T00:00:00.000Z");
  const policy = new CapabilityPolicy(undefined, () => clock);
  await policy.grant({
    taskId: "task-1",
    agentId: "agent-1",
    capability: "filesystem.read",
    grantedBy: "policy-engine",
    expiresAt: "2026-12-15T00:00:01.000Z"
  });
  await assert.rejects(
    () => policy.assertAllowed(action),
    (error: unknown) => error instanceof SecurityError && error.code === "CAPABILITY_DENIED"
  );
  clock = new Date("2026-12-15T00:00:02.000Z");
  await assert.rejects(
    () => policy.assertAllowed({ ...action, capability: "filesystem.read" }),
    (error: unknown) => error instanceof SecurityError && error.code === "CAPABILITY_DENIED"
  );
});

test("requires approval for sensitive capabilities beyond the initial exact list", async () => {
  const { capabilities, executor } = await setup();
  const deleteAction: ToolAction = { ...action, toolId: "file.delete", capability: "filesystem.delete" };
  await capabilities.grant({
    taskId: deleteAction.taskId,
    agentId: deleteAction.agentId,
    capability: deleteAction.capability,
    grantedBy: "policy-engine"
  });
  const record = await executor.requestApproval(deleteAction, "agent-1");
  assert.equal(record.status, "pending");
});

test("rejects approval requests for actions outside the configured approval policy", async () => {
  const { executor, capabilities } = await setup();
  await capabilities.grant({
    taskId: "task-1",
    agentId: "agent-1",
    capability: "filesystem.read",
    grantedBy: "policy-engine"
  });
  await assert.rejects(
    () => executor.requestApproval({ ...action, capability: "filesystem.read" }, "agent-1"),
    /does not require human approval/
  );
});

test("does not allow a granted capability to be substituted for a tool's registered capability", async () => {
  const { executor, capabilities } = await setup();
  let executions = 0;
  executor.registerTool("file.write", async () => { executions += 1; return "written"; }, "filesystem.write");
  await capabilities.grant({ taskId: "task-1", agentId: "agent-1", capability: "filesystem.read", grantedBy: "policy-engine" });
  await assert.rejects(
    () => executor.execute({ action: { ...action, capability: "filesystem.read" }, actorId: "agent-1" }),
    (error: unknown) => error instanceof SecurityError && error.code === "CAPABILITY_DENIED"
  );
  assert.equal(executions, 0);
});

test("rejects duplicate tool registration and unregistered tool execution", async () => {
  const { executor } = await setup();
  executor.registerTool("file.write", async () => "ok", "filesystem.write");
  assert.throws(() => executor.registerTool("file.write", async () => "duplicate"));
  await assert.rejects(
    () => executor.execute({ action: { ...action, toolId: "unknown.tool" }, actorId: "agent-1" }),
    (error: unknown) => error instanceof SecurityError && error.code === "TOOL_NOT_FOUND"
  );
});

test("audit records contain action digests but never raw tool arguments", async () => {
  const { executor, audit } = await setup();
  executor.registerTool("file.write", async () => "ok", "filesystem.write");
  const record = await executor.requestApproval(action, "agent-1");
  await executor.approve(record.id, "human-owner");
  await executor.execute({ action, actorId: "agent-1", approvalId: record.id });
  const serialized = JSON.stringify(await audit.list());
  assert.equal(serialized.includes("approved content"), false);
  assert.equal(serialized.includes("notes/report.txt"), false);
  assert.match(serialized, /actionDigest/);
});
