import assert from "node:assert/strict";
import testRunner from "node:test";
import { ModelDiscovery, ModelDiscoveryConfigSchema, rankModels } from "../src/modules/models/discovery.js";
import type { DiscoveredModel } from "../src/modules/models/discovery.js";

const provider = {
  id: "test-provider",
  baseUrl: "https://models.example/v1",
  tier: "free" as const,
  enabled: true,
  priority: 10
};

testRunner("discovery normalizes OpenAI-compatible model catalogs", async () => {
  const discovery = new ModelDiscovery(
    { providers: [provider], timeoutMs: 2_000 },
    {},
    async () => new Response(JSON.stringify({
      data: [{
        id: "model-alpha",
        context_length: 64_000,
        supported_parameters: ["tools"],
        architecture: { input_modalities: ["text"], output_modalities: ["text"] },
        pricing: { prompt: "0", completion: "0" },
        capabilities: ["coding", "general"]
      }]
    }), { status: 200, headers: { "content-type": "application/json" } })
  );

  const [result] = await discovery.discoverAll();
  assert.equal(result?.status, "ok");
  assert.equal(result?.models[0]?.modelId, "model-alpha");
  assert.equal(result?.models[0]?.contextLength, 64_000);
  assert.equal(result?.models[0]?.tier, "free");
  assert.deepEqual(result?.models[0]?.capabilities, ["coding", "general"]);
});

testRunner("discovery does not expose credentials in errors", async () => {
  const discovery = new ModelDiscovery(
    { providers: [{ ...provider, apiKeyEnv: "TEST_PROVIDER_KEY" }], timeoutMs: 2_000 },
    { TEST_PROVIDER_KEY: "" },
    async () => { throw new Error("must not be called"); }
  );
  const [result] = await discovery.discoverAll();
  assert.equal(result?.status, "error");
  assert.equal(result?.error, "Configured provider credential is unavailable.");
});

testRunner("discovery reports disabled providers without making requests", async () => {
  let requested = false;
  const discovery = new ModelDiscovery(
    { providers: [{ ...provider, enabled: false }], timeoutMs: 2_000 },
    {},
    async () => { requested = true; return new Response("[]"); }
  );
  const [result] = await discovery.discoverAll();
  assert.equal(result?.status, "disabled");
  assert.equal(requested, false);
});

testRunner("reported non-zero pricing overrides a free provider declaration", async () => {
  const discovery = new ModelDiscovery(
    { providers: [provider], timeoutMs: 2_000 },
    {},
    async () => new Response(JSON.stringify({ data: [{ id: "paid-model", pricing: { prompt: "0.1", completion: "0.2" } }] }))
  );
  const [result] = await discovery.discoverAll();
  assert.equal(result?.models[0]?.tier, "paid");
});

testRunner("ranking prefers verified task benchmark scores and excludes paid models by default", () => {
  const models: DiscoveredModel[] = [
    { providerId: "a", modelId: "unbenchmarked", tier: "free", providerPriority: 1, supportedParameters: [], inputModalities: [], outputModalities: [], capabilities: ["coding"], metadataConfidence: "partial" },
    { providerId: "b", modelId: "benchmark-winner", tier: "free", providerPriority: 20, supportedParameters: [], inputModalities: [], outputModalities: [], capabilities: ["coding"], metadataConfidence: "partial" },
    { providerId: "c", modelId: "paid-winner", tier: "paid", providerPriority: 0, supportedParameters: [], inputModalities: [], outputModalities: [], capabilities: ["coding"], metadataConfidence: "partial" }
  ];
  const ranked = rankModels(models, "coding", [
    { providerId: "b", modelId: "benchmark-winner", taskType: "coding", score: 91, benchmarkVersion: "v1", evaluatedAt: "2026-12-01T00:00:00.000Z" },
    { providerId: "c", modelId: "paid-winner", taskType: "coding", score: 99, benchmarkVersion: "v1", evaluatedAt: "2026-12-01T00:00:00.000Z" }
  ]);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0]?.model.modelId, "benchmark-winner");
  assert.equal(ranked[0]?.selectionBasis, "benchmark");
});

testRunner("discovery config rejects insecure non-local HTTP endpoints", () => {
  assert.throws(() => ModelDiscoveryConfigSchema.parse({
    providers: [{ ...provider, baseUrl: "http://remote.example/v1" }]
  }));
});
