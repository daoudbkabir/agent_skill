import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { WorkerError, WorkerManager } from "../../src/modules/workers/index.js";

const managers: WorkerManager[] = [];
const create = (options: ConstructorParameters<typeof WorkerManager>[0] = {}) => { const manager = new WorkerManager(options); managers.push(manager); return manager; };
afterEach(async () => { for (const manager of managers.splice(0)) await manager.shutdown(); });

test("creates, reuses, assigns, and terminates a task worker", async () => {
  const manager = create();
  assert.deepEqual(await manager.run({ taskId: "task-a", operation: "echo", input: { ok: true } }), { ok: true });
  assert.equal(manager.health().activeWorkers, 1);
  assert.deepEqual(await manager.run({ taskId: "task-a", operation: "echo", input: { reused: true } }), { reused: true });
  await manager.terminateTask("task-a");
  assert.equal(manager.health().activeWorkers, 0);
});

test("enforces timeout and recovers by assigning a fresh worker", async () => {
  const manager = create({ timeoutMs: 100 });
  await assert.rejects(() => manager.run({ taskId: "task-timeout", operation: "sleep", input: { ms: 200 } }), (error: unknown) => error instanceof WorkerError && error.code === "WORKER_TIMEOUT");
  assert.equal(manager.health().activeWorkers, 0);
  assert.deepEqual(await manager.run({ taskId: "task-timeout", operation: "echo", input: { recovered: true } }), { recovered: true });
});

test("cancels a running worker and rejects its request", async () => {
  const manager = create({ timeoutMs: 1_000 });
  const controller = new AbortController();
  const execution = manager.run({ taskId: "task-cancel", operation: "sleep", input: { ms: 200 }, signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(execution, (error: unknown) => error instanceof WorkerError && error.code === "WORKER_CANCELLED");
});

test("reports worker operation failures and does not share workers across tasks", async () => {
  const manager = create({ maxWorkers: 1 });
  await assert.rejects(() => manager.run({ taskId: "task-a", operation: "crash" }), (error: unknown) => error instanceof WorkerError && error.code === "WORKER_CRASHED");
  assert.equal(manager.health().activeWorkers, 0);
  assert.deepEqual(await manager.run({ taskId: "task-b", operation: "echo", input: { isolated: true } }), { isolated: true });
});

test("rejects an incorrect protocol response ID without waiting for a request timeout", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-skill-protocol-"));
  const script = join(root, "bad-worker.cjs");
  await writeFile(script, "process.stdout.write(JSON.stringify({type:'ready',workerId:'bad'})+'\\n'); process.stdin.on('data',()=>process.stdout.write(JSON.stringify({type:'result',id:'00000000-0000-0000-0000-000000000001',output:'wrong'})+'\\n'));\n");
  const manager = create({ workerScript: script, timeoutMs: 2_000 });
  const started = Date.now();
  await assert.rejects(() => manager.run({ taskId: "protocol-task", operation: "echo" }), (error: unknown) => error instanceof WorkerError && error.code === "WORKER_PROTOCOL");
  assert.equal(Date.now() - started < 1_500, true);
  await rm(root, { recursive: true, force: true });
});
