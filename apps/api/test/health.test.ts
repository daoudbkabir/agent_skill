import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { buildServer } from "../src/server.js";

const app = await buildServer();

before(async () => app.ready());
after(async () => app.close());

test("GET /health returns service health", async () => {
  const response = await app.inject({ method: "GET", url: "/health" });
  assert.equal(response.statusCode, 200);
  const body = response.json();
  assert.equal(body.status, "ok");
  assert.equal(body.service, "agent-skill-api");
  assert.equal(typeof body.timestamp, "string");
});
