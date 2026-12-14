import { mkdtemp, symlink, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { ApprovalService, CapabilityPolicy, InMemoryApprovalRepository, InMemoryAuditLog, SecureToolExecutor, SecurityError } from "../../src/modules/security/index.js";
import { WorkerError, WorkerManager } from "../../src/modules/workers/index.js";
import { WorkspaceManager, WorkspaceSecurityError, WorkspaceWorkerSession, registerWorkspaceTools } from "../../src/modules/workspace/index.js";

const fixtures: Array<{ root: string; manager: WorkspaceManager; workers: WorkerManager }> = [];
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "agent-skill-remediation-"));
  const workspaces = new WorkspaceManager({ rootDir: root, maxFileBytes: 64 });
  const workers = new WorkerManager({ workspaceRoot: root, maxFileBytes: 64 });
  fixtures.push({ root, manager: workspaces, workers });
  return { root, workspaces, workers, session: new WorkspaceWorkerSession(workspaces, workers) };
}
afterEach(async () => { for (const fixture of fixtures.splice(0)) { await fixture.workers.shutdown(); await rm(fixture.root, { recursive: true, force: true }); } });

function secureWorkspaceTools(workspaces: WorkspaceManager, workers: WorkerManager) {
  const capabilities = new CapabilityPolicy();
  for (const capability of ["filesystem.read", "filesystem.write", "filesystem.list"]) capabilities.grant({ taskId: "task-a", agentId: "agent", capability, grantedBy: "server-policy" });
  const executor = new SecureToolExecutor(capabilities, new ApprovalService(new InMemoryApprovalRepository()), new InMemoryAuditLog());
  registerWorkspaceTools(executor, workers, workspaces);
  return executor;
}

test("filesystem worker fails closed without a task workspace and cannot use cwd", async () => {
  const { workers } = await setup();
  await assert.rejects(() => workers.run({ taskId: "unassigned", operation: "filesystem.list" }), (error: unknown) => error instanceof WorkerError && error.code === "WORKSPACE_NOT_ASSIGNED");
  assert.equal(workers.health().activeWorkers, 0);
});

test("workspace session assigns only server-created task roots and cleans them up", async () => {
  const { workspaces, workers, session } = await setup();
  const taskA = await session.startTask("task-a");
  const taskB = await session.startTask("task-b");
  assert.notEqual(taskA, taskB);
  assert.throws(() => workers.assignWorkspace("task-a", taskB), (error: unknown) => error instanceof WorkerError && error.code === "WORKSPACE_NOT_ASSIGNED");
  await session.stopTask("task-a");
  assert.throws(() => workspaces.workspaceForTask("task-a"), (error: unknown) => error instanceof WorkspaceSecurityError && error.code === "TASK_NOT_ASSIGNED");
  assert.throws(() => workspaces.resolvePath(taskA, "secret.txt"), (error: unknown) => error instanceof WorkspaceSecurityError && error.code === "WORKSPACE_NOT_FOUND");
});

test("worker rejects traversal and symlink read/write escapes at the execution boundary", async () => {
  const { workspaces, workers, session } = await setup();
  const taskA = await session.startTask("task-a");
  const outside = join(taskA, "..", "outside-secret.txt");
  await writeFile(outside, "host secret");
  await assert.rejects(() => workers.run({ taskId: "task-a", operation: "filesystem.read", input: { path: "../outside-secret.txt" } }), /escapes its workspace/);
  const link = join(taskA, "read-link.txt");
  await symlink(outside, link);
  await assert.rejects(() => workers.run({ taskId: "task-a", operation: "filesystem.read", input: { path: "read-link.txt" } }), /resolves outside/);
  const writeTarget = join(taskA, "write-target.txt");
  await writeFile(writeTarget, "original");
  const writeLink = join(taskA, "write-link.txt");
  await symlink(writeTarget, writeLink);
  await assert.rejects(() => workers.run({ taskId: "task-a", operation: "filesystem.write", input: { path: "write-link.txt", content: "overwritten" } }));
  assert.equal(await (await import("node:fs/promises")).readFile(writeTarget, "utf8"), "original");
});

test("task A cannot access task B workspace and tools reject bypass outside SecureToolExecutor", async () => {
  const { workspaces, workers, session } = await setup();
  const taskA = await session.startTask("task-a");
  const taskB = await session.startTask("task-b");
  await workers.run({ taskId: "task-b", operation: "filesystem.write", input: { path: "private.txt", content: "task b" } });
  await assert.rejects(() => workers.run({ taskId: "task-a", operation: "filesystem.read", input: { path: `${taskB}/private.txt` } }), /escapes its workspace/);
  const executor = secureWorkspaceTools(workspaces, workers);
  await assert.rejects(() => executor.execute({ action: { taskId: "task-a", agentId: "agent", toolId: "filesystem.read", capability: "filesystem.read", arguments: { path: "private.txt" } }, actorId: "agent" }));
});
