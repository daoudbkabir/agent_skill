import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { createWorkerRuntime } from "../../src/modules/workers/index.js";
import { ApprovalRequiredError } from "../../src/modules/security/index.js";

const runtimes: Array<{ workspaceRoot: string; runtime: ReturnType<typeof createWorkerRuntime> }> = [];
afterEach(async () => {
  for (const { workspaceRoot, runtime } of runtimes.splice(0)) {
    await runtime.shutdown();
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test("composed worker runtime securely wires workspace tools through the executor", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "agent-skill-runtime-"));
  const runtime = createWorkerRuntime({ workspaceRoot, maxFileBytes: 256 });
  runtimes.push({ workspaceRoot, runtime });

  const taskId = "runtime-task";
  const agentId = "runtime-agent";
  const workspace = await runtime.session.startTask(taskId);
  assert.equal(runtime.workspaces.workspaceForTask(taskId), workspace);

  for (const capability of ["filesystem.read", "filesystem.write", "filesystem.list"]) {
    runtime.capabilities.grant({ taskId, agentId, capability, grantedBy: "runtime-test-policy" });
  }

  const writeAction = { taskId, agentId, toolId: "filesystem.write", capability: "filesystem.write", arguments: { path: "notes/hello.txt", content: "Milestone 5 runtime" } };
  let approvalId = "";
  await assert.rejects(
    () => runtime.executor.execute({ action: writeAction, actorId: agentId }),
    (error: unknown) => {
      if (!(error instanceof ApprovalRequiredError)) return false;
      approvalId = error.approval.id;
      return true;
    }
  );
  await runtime.executor.approve(approvalId, "human-reviewer");
  const write = await runtime.executor.execute({ action: writeAction, actorId: agentId, approvalId });
  assert.deepEqual(write, { path: "notes/hello.txt", bytes: 19 });

  const read = await runtime.executor.execute({
    action: { taskId, agentId, toolId: "filesystem.read", capability: "filesystem.read", arguments: { path: "notes/hello.txt" } },
    actorId: agentId
  });
  assert.equal(read, "Milestone 5 runtime");

  const listing = await runtime.executor.execute({
    action: { taskId, agentId, toolId: "filesystem.list", capability: "filesystem.list", arguments: { path: "notes" } },
    actorId: agentId
  });
  assert.deepEqual(listing, [{ name: "hello.txt", type: "file" }]);

  await runtime.session.stopTask(taskId);
  assert.equal(runtime.workspaces.hasTask(taskId), false);
});

test("runtime shutdown terminates workers and cleans every active task workspace", async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "agent-skill-runtime-shutdown-"));
  const runtime = createWorkerRuntime({ workspaceRoot, maxFileBytes: 256 });
  runtimes.push({ workspaceRoot, runtime });

  const workspace = await runtime.session.startTask("shutdown-task");
  assert.equal(runtime.workspaces.hasTask("shutdown-task"), true);
  await runtime.shutdown();
  assert.equal(runtime.workspaces.hasTask("shutdown-task"), false);
  await assert.rejects(() => import("node:fs/promises").then(({ stat }) => stat(workspace)));
});
