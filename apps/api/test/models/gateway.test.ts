import { test } from "node:test";
import assert from "node:assert/strict";
import { ModelGateway } from "../../src/modules/models/gateway.js";
import { ModelGatewayConfigSchema } from "../../src/modules/models/types.js";

const config = ModelGatewayConfigSchema.parse({
  providers: [
    { id: "paid-primary", baseUrl: "https://paid.example/v1", model: "paid-model", tier: "paid", priority: 1 },
    { id: "free-secondary", baseUrl: "https://free.example/v1", model: "free-model", tier: "free", priority: 20 },
    { id: "free-primary", baseUrl: "https://primary.example/v1", model: "primary-model", tier: "free", priority: 5 }
  ],
  maxRetriesPerProvider: 0
});
const input = { messages: [{ role: "user" as const, content: "Hello" }] };

test("routes to free providers before paid providers, regardless of paid priority", async () => {
  const requested: string[] = [];
  const gateway = new ModelGateway(config, {}, async (url) => {
    requested.push(String(url));
    return new Response(JSON.stringify({ choices: [{ message: { content: "free response" } }] }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  });
  const result = await gateway.chat(input);
  assert.equal(result.providerId, "free-primary");
  assert.match(requested[0] ?? "", /primary\.example/);
});

test("does not route to paid providers unless explicitly enabled", async () => {
  const freeDisabled = ModelGatewayConfigSchema.parse({
    providers: [{ id: "paid-only", baseUrl: "https://paid.example/v1", model: "paid-model", tier: "paid" }]
  });
  const gateway = new ModelGateway(freeDisabled, {}, async () => {
    throw new Error("Paid provider must not be called.");
  });
  await assert.rejects(() => gateway.chat(input), (error: unknown) =>
    error instanceof Error && error.message.includes("Paid providers are disabled")
  );
});

test("falls back to the next eligible provider after a rate limit", async () => {
  const calls: string[] = [];
  const gateway = new ModelGateway(config, {}, async (url) => {
    const target = String(url);
    calls.push(target);
    if (target.includes("primary.example")) {
      return new Response("rate limited", { status: 429 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "fallback response" } }] }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  });
  const result = await gateway.chat(input);
  assert.equal(result.providerId, "free-secondary");
  assert.equal(result.content, "fallback response");
  assert.equal(calls.length, 2);
});

test("requires HTTPS for remote providers and rejects duplicate provider IDs", () => {
  assert.throws(() => ModelGatewayConfigSchema.parse({
    providers: [{ id: "insecure", baseUrl: "http://provider.example/v1", model: "m", tier: "free" }]
  }));
  assert.throws(() => ModelGatewayConfigSchema.parse({
    providers: [
      { id: "same", baseUrl: "https://one.example/v1", model: "m1", tier: "free" },
      { id: "same", baseUrl: "https://two.example/v1", model: "m2", tier: "free" }
    ]
  }));
});

test("reports provider health without exposing credentials", async () => {
  const credentialConfig = ModelGatewayConfigSchema.parse({
    providers: [{
      id: "secured",
      baseUrl: "https://secured.example/v1",
      model: "secured-model",
      tier: "free",
      apiKeyEnv: "SECURED_PROVIDER_KEY"
    }]
  });
  const gateway = new ModelGateway(credentialConfig, { SECURED_PROVIDER_KEY: "never-return-this" }, async (_url, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer never-return-this");
    return new Response(JSON.stringify({
      choices: [{ message: { content: "ok" } }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 }
    }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const result = await gateway.chat(input);
  assert.deepEqual(result.usage, { promptTokens: 2, completionTokens: 3, totalTokens: 5 });
  assert.equal(JSON.stringify(gateway.getProviderHealth()).includes("never-return-this"), false);
});
