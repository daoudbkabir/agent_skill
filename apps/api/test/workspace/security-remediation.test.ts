import { mkdir, mkdtemp, symlink, writeFile, rm } from "node:fs/promises";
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
  await assert.rejects(() => workers.run({ taskId: "task-a", operation: "filesystem.read", input: { path: "read-link.txt" } }));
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
  await assert.rejects(() => workers.run({ taskId: "task-a", operation: "filesystem.read", input: { path: `${taskB}/private.txt` } }));
  const executor = secureWorkspaceTools(workspaces, workers);
  await assert.rejects(() => executor.execute({ action: { taskId: "task-a", agentId: "agent", toolId: "filesystem.read", capability: "filesystem.read", arguments: { path: "private.txt" } }, actorId: "agent" }));
});

test("descriptor-anchored traversal rejects a parent-directory symlink", async () => {
  const { workers, session } = await setup();
  const taskA = await session.startTask("task-a");
  const outside = join(taskA, "..", "outside-dir");
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "outside");
  await symlink(outside, join(taskA, "parent-link"));
  await assert.rejects(() => workers.run({ taskId: "task-a", operation: "filesystem.read", input: { path: "parent-link/secret.txt" } }));
});

test("same-task filesystem operations are serialized and writes cannot interleave", async () => {
  const { workers, session } = await setup();
  await session.startTask("task-a");
  await Promise.all([
    workers.run({ taskId: "task-a", operation: "filesystem.write", input: { path: "same.txt", content: "A".repeat(40) } }),
    workers.run({ taskId: "task-a", operation: "filesystem.write", input: { path: "same.txt", content: "B".repeat(40) } })
  ]);
  const result = await workers.run({ taskId: "task-a", operation: "filesystem.read", input: { path: "same.txt" } });
  assert.equal(result === "A".repeat(40) || result === "B".repeat(40), true);
});

test("queued cancellation does not execute after the active operation and cleanup waits for termination", async () => {
  const { workspaces, workers, session } = await setup();
  const workspace = await session.startTask("task-a");
  const active = workers.run({ taskId: "task-a", operation: "sleep", input: { ms: 200 } });
  const controller = new AbortController();
  const queued = workers.run({ taskId: "task-a", operation: "filesystem.write", input: { path: "should-not-exist.txt", content: "bad" }, signal: controller.signal });
  controller.abort();
  await assert.rejects(queued, (error: unknown) => error instanceof WorkerError && error.code === "WORKER_CANCELLED");
  await session.stopTask("task-a");
  await assert.rejects(active, (error: unknown) => error instanceof WorkerError && error.code === "WORKER_CANCELLED");
  await assert.rejects(() => rm(workspace));
  assert.throws(() => workspaces.workspaceForTask("task-a"), (error: unknown) => error instanceof WorkspaceSecurityError && error.code === "TASK_NOT_ASSIGNED");
});

test("worker crash clears stale assignment and restart receives a fresh workspace", async () => {
  const { workers, session } = await setup();
  const first = await session.startTask("task-a");
  await assert.rejects(() => workers.run({ taskId: "task-a", operation: "crash" }), (error: unknown) => error instanceof WorkerError && error.code === "WORKER_CRASHED");
  const second = await session.startTask("task-a");
  assert.notEqual(first, second);
  assert.deepEqual(await workers.run({ taskId: "task-a", operation: "filesystem.write", input: { path: "restart.txt", content: "fresh" } }), { path: "restart.txt", bytes: 5 });
});


test("WorkspaceManager read/write/list reject symlink components without following them", async () => {
  const { workspaces, session } = await setup();
  const workspace = await session.startTask("task-a");
  const outsideDir = join(workspace, "..", "outside-parent");
  await mkdir(outsideDir);
  await writeFile(join(outsideDir, "secret.txt"), "outside-secret");
  await symlink(outsideDir, join(workspace, "linked-parent"));
  await assert.rejects(() => workspaces.read(workspace, "linked-parent/secret.txt"));
  await assert.rejects(() => workspaces.write(workspace, "linked-parent/new.txt", "blocked"));
  await assert.rejects(() => workspaces.list(workspace, "linked-parent"));
  await symlink(join(outsideDir, "secret.txt"), join(workspace, "linked-file.txt"));
  await assert.rejects(() => workspaces.read(workspace, "linked-file.txt"));
  assert.equal(await (await import("node:fs/promises")).readFile(join(outsideDir, "secret.txt"), "utf8"), "outside-secret");
});

test("worker filesystem listing handles workspace root and requested nested directory", async () => {
  const { workspaces, workers, session } = await setup();
  const workspace = await session.startTask("task-list");
  await workspaces.write(workspace, "nested/inside.txt", "hello");
  const root = await workers.run({ taskId: "task-list", operation: "filesystem.list", input: { path: "." } });
  assert.deepEqual(root, [{ name: "nested", type: "directory" }]);
  const nested = await workers.run({ taskId: "task-list", operation: "filesystem.list", input: { path: "nested" } });
  assert.deepEqual(nested, [{ name: "inside.txt", type: "file" }]);
});

test("concurrent workspace starts are idempotent and start/stop transitions serialize", async () => {
  const { workspaces, session } = await setup();
  const [first, second, third] = await Promise.all([
    session.startTask("task-race"),
    session.startTask("task-race"),
    session.startTask("task-race")
  ]);
  assert.equal(first, second);
  assert.equal(second, third);
  await Promise.all([session.stopTask("task-race"), session.stopTask("task-race")]);
  assert.equal(workspaces.hasTask("task-race"), false);
  const restarted = await session.startTask("task-race");
  assert.notEqual(restarted, first);
});
