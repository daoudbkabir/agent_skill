import test from "node:test";
import assert from "node:assert/strict";
import { DiscoveredModelRouter } from "../src/modules/models/router.js";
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
