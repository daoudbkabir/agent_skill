import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServer } from "../src/server.js";

const directory = await mkdtemp(join(tmpdir(), "agent-os-api-"));
let failNextAgent: string | null = null;
const waitForAbortAgents = new Set<string>();
const agentAttempts = new Map<string, number>();
const agentIdempotencyKeys = new Map<string, string[]>();
const app = await buildServer({
  dataDir: directory,
  agentHandler: async ({ agent, idempotencyKey, signal }) => {
    agentAttempts.set(agent.id, (agentAttempts.get(agent.id) ?? 0) + 1);
    agentIdempotencyKeys.set(agent.id, [...(agentIdempotencyKeys.get(agent.id) ?? []), idempotencyKey]);
    if (waitForAbortAgents.has(agent.id)) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    if (failNextAgent === agent.id) {
      failNextAgent = null;
      throw new Error("temporary provider failure");
    }
    return {
      output: `completed by ${agent.id}`,
      metadata: { providerId: "test-provider", model: "test-model", attemptedProviders: ["test-provider"], fallbackCount: 0, promptTokens: 11, completionTokens: 7, totalTokens: 18 }
    };
  }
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
  const startedEvent = finalTask.events.find((event: { type: string }) => event.type === "agent.started");
  const completedEvent = finalTask.events.find((event: { type: string }) => event.type === "agent.completed");
  assert.ok(startedEvent.metadata.attemptId, "attempt identity is included in the audit trail");
  assert.equal(completedEvent.metadata.attemptId, startedEvent.metadata.attemptId);
  assert.equal(completedEvent.metadata.providerId, "test-provider");
  assert.equal(completedEvent.metadata.model, "test-model");
  assert.deepEqual(completedEvent.metadata.attemptedProviders, ["test-provider"]);
  assert.equal(completedEvent.metadata.fallbackCount, 0);
  assert.equal(completedEvent.metadata.promptTokens, 11);
  assert.equal(completedEvent.metadata.completionTokens, 7);
  assert.equal(typeof completedEvent.metadata.latencyMs, "number");

  const audit = await app.inject({ method: "GET", url: `/tasks/${created.id}/audit` });
  assert.equal(audit.statusCode, 200);
  assert.equal(audit.json().taskId, created.id);
  assert.equal(audit.json().events.length, finalTask.events.length);
  assert.ok(!audit.body.includes("Build a small research report."), "audit endpoint must not return task prompts");
  assert.ok(!audit.body.includes("Collect facts."), "audit endpoint must not return agent instructions");
  assert.ok(!audit.body.includes("completed by researcher"), "audit endpoint must not return agent outputs");

  const invalidAudit = await app.inject({ method: "GET", url: "/tasks/not-a-uuid/audit" });
  assert.equal(invalidAudit.statusCode, 400);
  const missingAudit = await app.inject({ method: "GET", url: "/tasks/00000000-0000-4000-8000-000000000000/audit" });
  assert.equal(missingAudit.statusCode, 404);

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


test("failed task retry reruns only failed agents and preserves completed outputs", async () => {
  agentAttempts.clear();
  agentIdempotencyKeys.clear();
  failNextAgent = "researcher";
  const create = await app.inject({
    method: "POST",
    url: "/tasks",
    payload: {
      prompt: "Research and draft a short report.",
      agents: [
        { id: "researcher", instruction: "Collect verified facts." },
        { id: "writer", instruction: "Draft the report." }
      ],
      maxParallelAgents: 1
    }
  });
  assert.equal(create.statusCode, 201);
  const created = create.json();
  const firstRun = await app.inject({ method: "POST", url: `/tasks/${created.id}/run` });
  assert.equal(firstRun.statusCode, 202);

  let failedTask = created;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const response = await app.inject({ method: "GET", url: `/tasks/${created.id}` });
    failedTask = response.json();
    if (failedTask.status === "failed" || failedTask.status === "completed") break;
  }
  assert.equal(failedTask.status, "failed");
  assert.equal(failedTask.agents[0].status, "failed");
  assert.equal(failedTask.agents[1].status, "completed");
  const failedAuditEvent = failedTask.events.find((event: { type: string; agentId?: string }) => event.type === "agent.failed" && event.agentId === "researcher");
  assert.ok(failedAuditEvent.metadata.attemptId, "failed attempts retain their attempt identity");
  assert.equal(typeof failedAuditEvent.metadata.latencyMs, "number");
  const preservedWriterOutput = failedTask.agents[1].output;

  const retry = await app.inject({ method: "POST", url: `/tasks/${created.id}/retry` });
  assert.equal(retry.statusCode, 202);
  assert.equal(retry.json().retry, true);

  let retriedTask = failedTask;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const response = await app.inject({ method: "GET", url: `/tasks/${created.id}` });
    retriedTask = response.json();
    if (retriedTask.status === "failed" || retriedTask.status === "completed") break;
  }
  assert.equal(retriedTask.status, "completed");
  assert.equal(retriedTask.agents[0].output, "completed by researcher");
  assert.equal(retriedTask.agents[1].output, preservedWriterOutput);
  assert.equal(agentAttempts.get("researcher"), 2);
  assert.equal(agentAttempts.get("writer"), 1);
  const researcherKeys = agentIdempotencyKeys.get("researcher") ?? [];
  assert.equal(researcherKeys.length, 2);
  assert.notEqual(researcherKeys[0], researcherKeys[1], "an explicit retry must receive a fresh idempotency key");
  assert.ok(retriedTask.events.some((event: { type: string }) => event.type === "task.retry_queued"));
  assert.ok(retriedTask.events.some((event: { type: string }) => event.type === "agent.retry_queued"));
  const retryStartedEvents = retriedTask.events.filter((event: { type: string; agentId?: string }) => event.type === "agent.started" && event.agentId === "researcher");
  assert.equal(retryStartedEvents.length, 2);
  assert.notEqual(retryStartedEvents[0].metadata.attemptId, retryStartedEvents[1].metadata.attemptId);
});


test("cancelling a running task waits until worker and task states are durably cancelled", async () => {
  waitForAbortAgents.add("slow-agent-a");
  waitForAbortAgents.add("slow-agent-b");
  const create = await app.inject({
    method: "POST",
    url: "/tasks",
    payload: {
      prompt: "Cancel a deliberately blocked task.",
      agents: [
        { id: "slow-agent-a", instruction: "Wait until cancellation." },
        { id: "slow-agent-b", instruction: "Wait until cancellation." }
      ],
      maxParallelAgents: 2
    }
  });
  assert.equal(create.statusCode, 201);
  const created = create.json();
  const run = await app.inject({ method: "POST", url: `/tasks/${created.id}/run` });
  assert.equal(run.statusCode, 202);

  let runningTask = created;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const response = await app.inject({ method: "GET", url: `/tasks/${created.id}` });
    runningTask = response.json();
    if (runningTask.agents.every((agent: { status: string }) => agent.status === "running")) break;
  }
  assert.equal(runningTask.status, "running");
  assert.deepEqual(runningTask.agents.map((agent: { status: string }) => agent.status), ["running", "running"]);

  const cancelled = await app.inject({ method: "POST", url: `/tasks/${created.id}/cancel` });
  assert.equal(cancelled.statusCode, 200);
  const finalTask = cancelled.json();
  assert.equal(finalTask.status, "cancelled");
  assert.deepEqual(finalTask.agents.map((agent: { status: string }) => agent.status), ["cancelled", "cancelled"]);
  assert.ok(finalTask.agents.every((agent: { finishedAt: string | null }) => agent.finishedAt));
  assert.ok(finalTask.events.some((event: { type: string }) => event.type === "agent.cancelled"));
  assert.ok(finalTask.events.some((event: { type: string }) => event.type === "task.cancelled"));

  const persisted = await app.inject({ method: "GET", url: `/tasks/${created.id}` });
  assert.equal(persisted.json().status, "cancelled");
  assert.deepEqual(persisted.json().agents.map((agent: { status: string }) => agent.status), ["cancelled", "cancelled"]);
  waitForAbortAgents.clear();
});

test("queued task cancellation is terminal and prevents later execution", async () => {
  const create = await app.inject({
    method: "POST",
    url: "/tasks",
    payload: {
      prompt: "Cancel before execution.",
      agents: [{ id: "not-started", instruction: "Do not run." }]
    }
  });
  const created = create.json();
  const cancelled = await app.inject({ method: "POST", url: `/tasks/${created.id}/cancel` });
  assert.equal(cancelled.statusCode, 200);
  assert.equal(cancelled.json().status, "cancelled");
  assert.equal(cancelled.json().agents[0].status, "cancelled");

  const run = await app.inject({ method: "POST", url: `/tasks/${created.id}/run` });
  assert.equal(run.statusCode, 409);
  const finalTask = await app.inject({ method: "GET", url: `/tasks/${created.id}` });
  assert.equal(finalTask.json().status, "cancelled");
  assert.equal(agentAttempts.get("not-started") ?? 0, 0);
});

test("retry rejects tasks that are not failed", async () => {
  const create = await app.inject({
    method: "POST",
    url: "/tasks",
    payload: {
      prompt: "Do not retry a queued task.",
      agents: [{ id: "reviewer", instruction: "Review." }]
    }
  });
  const task = create.json();
  const retry = await app.inject({ method: "POST", url: `/tasks/${task.id}/retry` });
  assert.equal(retry.statusCode, 409);
});
