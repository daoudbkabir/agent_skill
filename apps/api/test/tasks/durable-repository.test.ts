import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { JsonlTaskRepository } from "../../src/modules/tasks/durable-repository.js";
import { TaskOrchestrator } from "../../src/modules/tasks/orchestrator.js";

const baseInput = {
  prompt: "Complete a multi-step project.",
  agents: [
    { id: "planner", instruction: "Plan the work." },
    { id: "builder", instruction: "Build the work." }
  ],
  maxParallelAgents: 1,
  initialContext: { project: "durability-test" }
};

async function withTempDir(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "agent-os-journal-"));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test("persists task creation and updates across repository instances", async () => {
  await withTempDir(async (directory) => {
    const file = join(directory, "tasks.jsonl");
    const first = await JsonlTaskRepository.open(file);
    const orchestrator = new TaskOrchestrator(first, async ({ agent }) => ({ output: `${agent.id} finished` }));
    const created = await orchestrator.create(baseInput);
    const completed = await orchestrator.execute(created.id);

    const reopened = await JsonlTaskRepository.open(file);
    const restored = await reopened.get(created.id);
    assert.equal(restored?.status, "completed");
    assert.equal(restored?.agents[0]?.output, "planner finished");
    assert.equal(restored?.agents[1]?.output, "builder finished");
    assert.equal(restored?.version, completed.version);
  });
});

test("recovers running tasks and preserves already completed agent outputs", async () => {
  await withTempDir(async (directory) => {
    const file = join(directory, "tasks.jsonl");
    const repository = await JsonlTaskRepository.open(file);
    const orchestrator = new TaskOrchestrator(repository, async ({ agent }) => ({ output: `${agent.id} output` }));
    const created = await orchestrator.create(baseInput);
    await repository.update(created.id, (task) => ({
      ...task,
      status: "running",
      agents: task.agents.map((agent, index) => index === 0
        ? { ...agent, status: "completed", output: "preserve me", finishedAt: new Date().toISOString() }
        : { ...agent, status: "running", startedAt: new Date().toISOString(), attemptId: "11111111-1111-4111-8111-111111111111" })
    }));

    const recoveredRepository = await JsonlTaskRepository.open(file);
    const recovered = await recoveredRepository.get(created.id);
    assert.equal(recovered?.status, "queued");
    assert.equal(recovered?.agents[0]?.output, "preserve me");
    assert.equal(recovered?.agents[0]?.status, "completed");
    assert.equal(recovered?.agents[1]?.status, "pending");
    assert.equal(recovered?.agents[1]?.attemptId, "11111111-1111-4111-8111-111111111111");
    assert.equal(recovered?.events.some((event) => event.type === "task.recovered"), true);

    let calls = 0;
    let resumedIdempotencyKey = "";
    const resumed = await new TaskOrchestrator(recoveredRepository, async ({ agent, idempotencyKey }) => {
      calls += 1;
      resumedIdempotencyKey = idempotencyKey;
      return { output: `${agent.id} resumed` };
    }).execute(created.id);
    assert.equal(calls, 1);
    assert.equal(resumed.status, "completed");
    assert.equal(resumed.agents[0]?.output, "preserve me");
    assert.equal(resumed.agents[1]?.output, "builder resumed");
    assert.equal(resumedIdempotencyKey, "11111111-1111-4111-8111-111111111111");
  });
});

test("ignores a torn final journal line but rejects corruption in committed history", async () => {
  await withTempDir(async (directory) => {
    const file = join(directory, "tasks.jsonl");
    const repository = await JsonlTaskRepository.open(file);
    const orchestrator = new TaskOrchestrator(repository, async () => ({ output: "done" }));
    await orchestrator.create(baseInput);
    const original = await readFile(file, "utf8");
    await import("node:fs/promises").then(({ appendFile }) => appendFile(file, '{"partial":'));
    const reopened = await JsonlTaskRepository.open(file);
    assert.equal((await reopened.list()).length, 1);
    await rm(file);
    await import("node:fs/promises").then(({ writeFile }) => writeFile(file, `{bad json}\n`));
    await assert.rejects(() => JsonlTaskRepository.open(file), /corrupt at line 1/);
    assert.ok(original.length > 0);
  });
});
