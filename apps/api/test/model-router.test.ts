import test from "node:test";
import assert from "node:assert/strict";
import { DiscoveredModelRouter } from "../src/modules/models/router.js";
import { ModelGateway } from "../src/modules/models/gateway.js";
import { ModelDiscoveryConfigSchema } from "../src/modules/models/discovery.js";
import { ModelGatewayConfigSchema } from "../src/modules/models/types.js";

const discoveryConfig = ModelDiscoveryConfigSchema.parse({
  providers: [{
    id: "free-provider",
    baseUrl: "https://provider.example/v1",
    tier: "free",
    enabled: true,
    priority: 5
  }],
  timeoutMs: 2_000
});
const gatewayConfig = ModelGatewayConfigSchema.parse({
  providers: [],
  allowPaidProviders: false,
  timeoutMs: 2_000,
  maxRetriesPerProvider: 0,
  circuitFailureThreshold: 2,
  circuitCooldownMs: 1_000
});

test("router discovers and calls an eligible free model, caching the catalog", async () => {
  const calls: string[] = [];
  const request: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("/models")) {
      return new Response(JSON.stringify({
        data: [{ id: "free-model", capabilities: ["coding"], pricing: { prompt: "0", completion: "0" } }]
      }), { status: 200 });
    }
    if (url.endsWith("/chat/completions")) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: "code result" } }],
        usage: { total_tokens: 12 }
      }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  const router = new DiscoveredModelRouter(discoveryConfig, gatewayConfig, {}, request, 60_000);
  const result = await router.chat({
    taskType: "coding",
    messages: [{ role: "user", content: "Write a function." }]
  });
  assert.equal(result.content, "code result");
  assert.equal(result.model, "free-model");
  assert.equal(result.selection.basis, "provider-metadata");
  assert.equal(calls.filter((url) => url.endsWith("/models")).length, 1);

  await router.listModels();
  assert.equal(calls.filter((url) => url.endsWith("/models")).length, 1);
});

test("router never selects a model reported as paid when paid use is disabled", async () => {
  let chatCalled = false;
  const request: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/models")) {
      return new Response(JSON.stringify({
        data: [{ id: "paid-model", pricing: { prompt: "0.01", completion: "0.02" } }]
      }), { status: 200 });
    }
    chatCalled = true;
    return new Response(JSON.stringify({ choices: [{ message: { content: "should not run" } }] }));
  };
  const router = new DiscoveredModelRouter(discoveryConfig, gatewayConfig, {}, request);
  await assert.rejects(() => router.chat({
    taskType: "general",
    messages: [{ role: "user", content: "Hello" }]
  }), /No eligible discovered model/);
  assert.equal(chatCalled, false);
});

test("router returns a clear error when no catalog provider is configured", async () => {
  const emptyDiscovery = ModelDiscoveryConfigSchema.parse({ providers: [] });
  const router = new DiscoveredModelRouter(emptyDiscovery, gatewayConfig, {}, fetch);
  await assert.rejects(() => router.chat({
    taskType: "general",
    messages: [{ role: "user", content: "Hello" }]
  }), /No eligible discovered model/);
});


test("router prefers the latest persisted benchmark profile for the requested task", async () => {
  let selectedModel = "";
  const request: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/models")) {
      return new Response(JSON.stringify({
        data: [
          { id: "metadata-first", pricing: { prompt: "0", completion: "0" }, capabilities: ["coding"] },
          { id: "benchmark-first", pricing: { prompt: "0", completion: "0" }, capabilities: ["coding"] }
        ]
      }), { status: 200 });
    }
    if (url.endsWith("/chat/completions")) {
      const body = JSON.parse(String(init?.body)) as { model: string };
      selectedModel = body.model;
      return new Response(JSON.stringify({ choices: [{ message: { content: "selected" } }] }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  const benchmarkRepository = {
    async list() {
      return [
        { providerId: "free-provider", modelId: "metadata-first", taskType: "coding", score: 45, benchmarkVersion: "baseline-v1", evaluatedAt: "2026-12-25T10:00:00.000Z" },
        { providerId: "free-provider", modelId: "benchmark-first", taskType: "coding", score: 98, benchmarkVersion: "baseline-v1", evaluatedAt: "2026-12-25T10:00:00.000Z" }
      ];
    }
  };
  const router = new DiscoveredModelRouter(discoveryConfig, gatewayConfig, {}, request, 60_000, benchmarkRepository);
  const result = await router.chat({
    taskType: "coding",
    messages: [{ role: "user", content: "Write a function." }]
  });
  assert.equal(selectedModel, "benchmark-first");
  assert.equal(result.selection.basis, "benchmark");
  assert.equal(result.selection.benchmarkScore, 98);
});


test("router falls back to another free provider and opens a failing provider circuit", async () => {
  const discovery = ModelDiscoveryConfigSchema.parse({
    providers: [
      { id: "provider-a", baseUrl: "https://a.example/v1", tier: "free", enabled: true, priority: 1 },
      { id: "provider-b", baseUrl: "https://b.example/v1", tier: "free", enabled: true, priority: 2 }
    ],
    timeoutMs: 2_000
  });
  const gateway = ModelGatewayConfigSchema.parse({
    ...gatewayConfig,
    circuitFailureThreshold: 1,
    circuitCooldownMs: 60_000
  });
  const chatCalls = new Map<string, number>();
  const request: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/models")) {
      const provider = url.includes("a.example") ? "provider-a" : "provider-b";
      return new Response(JSON.stringify({
        data: [{ id: provider + "-model", pricing: { prompt: "0", completion: "0" }, capabilities: ["general"] }]
      }), { status: 200 });
    }
    const provider = url.includes("a.example") ? "provider-a" : "provider-b";
    chatCalls.set(provider, (chatCalls.get(provider) ?? 0) + 1);
    if (provider === "provider-a") return new Response("temporarily unavailable", { status: 503 });
    return new Response(JSON.stringify({ choices: [{ message: { content: "served by backup" } }] }), { status: 200 });
  };
  const router = new DiscoveredModelRouter(discovery, gateway, {}, request, 60_000);

  const first = await router.chat({
    taskType: "general",
    messages: [{ role: "user", content: "Run the task." }]
  });
  assert.equal(first.content, "served by backup");
  assert.deepEqual(first.selection.attemptedProviders, ["provider-a", "provider-b"]);
  assert.equal(first.selection.fallbackCount, 1);
  assert.equal(router.listProviderHealth().find((item) => item.providerId === "provider-a")?.consecutiveFailures, 1);

  const second = await router.chat({
    taskType: "general",
    messages: [{ role: "user", content: "Run another task." }]
  });
  assert.equal(second.providerId, "provider-b");
  assert.deepEqual(second.selection.attemptedProviders, ["provider-b"]);
  assert.equal(second.selection.fallbackCount, 1);
  assert.equal(chatCalls.get("provider-a"), 1, "open circuit prevents repeated calls during cooldown");
  assert.equal(chatCalls.get("provider-b"), 2);
});

test("router does not retry a rate-limited provider before falling back", async () => {
  const discovery = ModelDiscoveryConfigSchema.parse({
    providers: [
      { id: "limited", baseUrl: "https://limited.example/v1", tier: "free", enabled: true, priority: 1 },
      { id: "backup", baseUrl: "https://backup.example/v1", tier: "free", enabled: true, priority: 2 }
    ]
  });
  const gateway = ModelGatewayConfigSchema.parse({ ...gatewayConfig, maxRetriesPerProvider: 2 });
  const calls = new Map<string, number>();
  const request: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/models")) {
      const provider = url.includes("limited.example") ? "limited" : "backup";
      return new Response(JSON.stringify({ data: [{ id: provider + "-model", pricing: { prompt: "0", completion: "0" } }] }));
    }
    const provider = url.includes("limited.example") ? "limited" : "backup";
    calls.set(provider, (calls.get(provider) ?? 0) + 1);
    if (provider === "limited") return new Response("rate limited", { status: 429 });
    return new Response(JSON.stringify({ choices: [{ message: { content: "backup response" } }] }));
  };
  const router = new DiscoveredModelRouter(discovery, gateway, {}, request);
  const result = await router.chat({
    taskType: "general",
    messages: [{ role: "user", content: "Continue with fallback." }]
  });
  assert.equal(result.providerId, "backup");
  assert.equal(calls.get("limited"), 1, "HTTP 429 should not be retried on the same provider");
  assert.equal(calls.get("backup"), 1);
});


test("model gateway returns provider attempts and fallback count for task auditing", async () => {
  const config = ModelGatewayConfigSchema.parse({
    providers: [
      { id: "provider-a", baseUrl: "https://a.example/v1", model: "a-model", tier: "free", enabled: true, priority: 1 },
      { id: "provider-b", baseUrl: "https://b.example/v1", model: "b-model", tier: "free", enabled: true, priority: 2 }
    ],
    timeoutMs: 2_000,
    maxRetriesPerProvider: 0,
    circuitFailureThreshold: 3,
    circuitCooldownMs: 1_000
  });
  const gateway = new ModelGateway(config, {}, async (input) => {
    if (String(input).includes("a.example")) return new Response("temporarily unavailable", { status: 503 });
    return new Response(JSON.stringify({
      choices: [{ message: { content: "served by backup" } }],
      usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 }
    }), { status: 200 });
  });

  const result = await gateway.chat({
    messages: [{ role: "user", content: "Run a task." }]
  });
  assert.equal(result.providerId, "provider-b");
  assert.equal(result.model, "b-model");
  assert.deepEqual(result.attemptedProviders, ["provider-a", "provider-b"]);
  assert.equal(result.fallbackCount, 1);
  assert.equal(result.usage?.totalTokens, 10);
});
