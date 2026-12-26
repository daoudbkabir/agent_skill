import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/server.js";

const directory = await mkdtemp(join(tmpdir(), "agent-os-api-"));
const app = await buildServer({
  dataDir: directory,
  agentHandler: async ({ agent }) => ({ output: `completed by ${agent.id}` })
});

before(async () => app.ready());
after(async () => {
  await app.close();
  await rm(directory, { recursive: true, force: true });
});

test("task API creates, runs, lists, and retrieves durable tasks", async () => {
  const create = await app.inject({
    method: "POST",
    url: "/tasks",
    payload: {
      prompt: "Build a small research report.",
      agents: [{ id: "researcher", instruction: "Collect facts." }],
      maxParallelAgents: 1
    }
  });
  assert.equal(create.statusCode, 201);
  const created = create.json();
  assert.equal(created.status, "queued");

  const run = await app.inject({ method: "POST", url: `/tasks/${created.id}/run` });
  assert.equal(run.statusCode, 202);

  let finalTask = created;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const response = await app.inject({ method: "GET", url: `/tasks/${created.id}` });
    finalTask = response.json();
    if (finalTask.status === "completed" || finalTask.status === "failed") break;
  }
  assert.equal(finalTask.status, "completed");
  assert.equal(finalTask.agents[0].output, "completed by researcher");
  assert.ok(finalTask.agents[0].startedAt, "agent start time is recorded");
  assert.ok(finalTask.agents[0].finishedAt, "agent finish time is recorded");
  assert.deepEqual(
    finalTask.events.map((event: { type: string }) => event.type),
    ["task.created", "task.started", "agent.started", "agent.completed", "task.completed"]
  );
  assert.ok(finalTask.events.every((event: { at: string; message: string }) => event.at && event.message));

  const list = await app.inject({ method: "GET", url: "/tasks?limit=10" });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().tasks.length, 1);
});

test("task API validates malformed input and identifiers", async () => {
  const invalidBody = await app.inject({ method: "POST", url: "/tasks", payload: { prompt: "" } });
  assert.equal(invalidBody.statusCode, 400);
  const invalidId = await app.inject({ method: "GET", url: "/tasks/not-a-uuid" });
  assert.equal(invalidId.statusCode, 400);
  const missing = await app.inject({ method: "GET", url: "/tasks/00000000-0000-4000-8000-000000000000" });
  assert.equal(missing.statusCode, 404);
});
