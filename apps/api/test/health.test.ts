import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { buildServer } from "../src/server.js";
import { InMemoryTaskRepository } from "../src/modules/tasks/repository.js";

const app = await buildServer();

before(async () => app.ready());
after(async () => app.close());

test("GET /health returns service health", async () => {
  const response = await app.inject({ method: "GET", url: "/health" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.status, "ok");
  assert.equal(body.service, "agent-skill-api");
  assert.equal(body.persistence, "memory");
  assert.equal(typeof body.timestamp, "string");
});

test("all API responses include restrictive baseline security headers", async () => {
  const response = await app.inject({ method: "GET", url: "/health" });
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.headers["x-frame-options"], "DENY");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  assert.equal(response.headers["permissions-policy"], "camera=(), microphone=(), geolocation=()");
  assert.equal(
    response.headers["content-security-policy"],
    "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
  );
  assert.equal(response.headers["cache-control"], "no-store");
});

test("unknown routes also receive baseline security headers", async () => {
  const response = await app.inject({ method: "GET", url: "/not-a-route" });
  assert.equal(response.statusCode, 404);
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.headers["content-security-policy"]?.includes("default-src 'none'"), true);
  assert.equal(response.headers["cache-control"], "no-store");
});

test("server exposes an injected task repository to internal modules", async () => {
  const repository = new InMemoryTaskRepository();
  const customApp = await buildServer({ taskRepository: repository });
  try {
    assert.equal(customApp.taskRepository, repository);
    assert.equal(customApp.persistenceMode, "custom");
    assert.ok(customApp.approvalRepository);
    assert.ok(customApp.approvalService);
    assert.ok(customApp.auditLog);
    assert.ok(customApp.capabilityGrantRepository);
    assert.ok(customApp.capabilityPolicy);
    await customApp.ready();
    const response = await customApp.inject({ method: "GET", url: "/health" });
    assert.equal(response.json().persistence, "custom");
  } finally {
    await customApp.close();
  }
});
