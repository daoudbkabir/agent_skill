import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryTaskRepository, TaskConflictError } from "../../src/modules/tasks/repository.js";
import { TaskOrchestrator } from "../../src/modules/tasks/orchestrator.js";

const input = {
  prompt: "Prepare a concise research summary.",
  agents: [
    { id: "researcher", instruction: "Collect key facts." },
    { id: "analyst", instruction: "Analyze the findings." },
    { id: "writer", instruction: "Write the final summary." }
  ],
  maxParallelAgents: 2,
  initialContext: { topic: "agent orchestration" }
};

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("creates a queued task and executes agents with the configured concurrency cap", async () => {
  let active = 0;
  let maximumActive = 0;
  const repository = new InMemoryTaskRepository();
  const orchestrator = new TaskOrchestrator(repository, async ({ agent, sharedContext }) => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await delay(10);
    active -= 1;
    return {
      output: `${agent.id} completed`,
      contextUpdates: { [agent.id]: sharedContext.topic ?? "" }
    };
  });

  const created = await orchestrator.create(input);
  assert.equal(created.status, "queued");
  assert.equal(created.agents.length, 3);

  const completed = await orchestrator.execute(created.id);
  assert.equal(completed.status, "completed");
  assert.equal(completed.agents.every((agent) => agent.status === "completed"), true);
  assert.equal(maximumActive, 2);
  assert.deepEqual(Object.keys(completed.sharedContext).sort(), ["analyst", "researcher", "topic", "writer"]);
  assert.equal(completed.events.some((event) => event.type === "task.completed"), true);
});

test("coalesces duplicate execute calls so agents are not run twice", async () => {
  let calls = 0;
  const orchestrator = new TaskOrchestrator(new InMemoryTaskRepository(), async () => {
    calls += 1;
    await delay(5);
    return { output: "done" };
  });
  const created = await orchestrator.create({ ...input, agents: [input.agents[0]!] });
  const [first, second] = await Promise.all([
    orchestrator.execute(created.id),
    orchestrator.execute(created.id)
  ]);
  assert.equal(first.id, second.id);
  assert.equal(calls, 1);
});

test("marks a task failed when an agent throws", async () => {
  const orchestrator = new TaskOrchestrator(new InMemoryTaskRepository(), async ({ agent }) => {
    if (agent.id === "researcher") throw new Error("provider unavailable");
    return { output: "done" };
  });
  const created = await orchestrator.create({ ...input, agents: input.agents.slice(0, 2) });
  const result = await orchestrator.execute(created.id);
  assert.equal(result.status, "failed");
  assert.equal(result.agents.find((agent) => agent.id === "researcher")?.status, "failed");
  assert.match(result.agents.find((agent) => agent.id === "researcher")?.error ?? "", /provider unavailable/);
});

test("cancels a running task and signals its active agent", async () => {
  let wasAborted = false;
  const orchestrator = new TaskOrchestrator(new InMemoryTaskRepository(), async ({ signal }) => {
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => {
        wasAborted = true;
        resolve();
      }, { once: true });
    });
    return { output: "handler observed cancellation" };
  });
  const created = await orchestrator.create({ ...input, agents: [input.agents[0]!] });
  const execution = orchestrator.execute(created.id);
  await delay(5);
  await orchestrator.cancel(created.id);
  const result = await execution;
  assert.equal(wasAborted, true);
  assert.equal(result.status, "cancelled");
  assert.equal(result.agents[0]?.status, "cancelled");
});

test("rejects invalid duplicate agent IDs and invalid state transitions", async () => {
  const orchestrator = new TaskOrchestrator(new InMemoryTaskRepository(), async () => ({ output: "done" }));
  await assert.rejects(
    () => orchestrator.create({ ...input, agents: [input.agents[0]!, input.agents[0]!] }),
    /Agent IDs must be unique/
  );
  const created = await orchestrator.create({ ...input, agents: [input.agents[0]!] });
  await orchestrator.execute(created.id);
  await assert.rejects(() => orchestrator.execute(created.id), TaskConflictError);
});
