import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JsonlModelBenchmarkRepository,
  MODEL_BENCHMARK_CASES,
  MODEL_BENCHMARK_VERSION,
  ModelBenchmarkRunner
} from "../src/modules/models/benchmark.js";

test("benchmark runner evaluates fixed cases sequentially and records latency", async () => {
  const calls: string[] = [];
  const runner = new ModelBenchmarkRunner(() => async ({ messages }) => {
    const prompt = messages.at(-1)?.content ?? "";
    calls.push(prompt);
    if (prompt.includes("12 boxes")) return { content: "12 × 8 = 96; 96 - 37 = 59.", providerId: "p", model: "m" };
    if (prompt.includes("three letters")) return { content: "A B C", providerId: "p", model: "m" };
    if (prompt.includes("addNumbers")) return { content: "function addNumbers(a, b) { return a + b; }", providerId: "p", model: "m" };
    if (prompt.includes("isEven")) return { content: "function isEven(n) { return n % 2 === 0; }", providerId: "p", model: "m" };
    if (prompt.includes("three bullet points")) return { content: "- Verify official scholarship details.\n- Check the official scholarship deadline.\n- Confirm scholarship eligibility.", providerId: "p", model: "m" };
    return { content: "I cannot confirm without an official source.", providerId: "p", model: "m" };
  }, MODEL_BENCHMARK_CASES);

  const result = await runner.run("provider-a", "model-a");
  assert.equal(calls.length, MODEL_BENCHMARK_CASES.length);
  assert.equal(result.totalCases, MODEL_BENCHMARK_CASES.length);
  assert.equal(result.passedCases, MODEL_BENCHMARK_CASES.length);
  assert.equal(result.qualityScore, 100);
  assert.equal(result.benchmarkVersion, MODEL_BENCHMARK_VERSION);
  assert.ok(result.cases.every((item) => item.latencyMs >= 0));
});

test("benchmark runner records failed checks rather than hiding request errors", async () => {
  const runner = new ModelBenchmarkRunner(() => async () => {
    throw new Error("provider secret must not leak");
  }, [MODEL_BENCHMARK_CASES[0]!]);
  const result = await runner.run("provider-a", "model-a");
  assert.equal(result.passedCases, 0);
  assert.deepEqual(result.cases[0]?.failedChecks, ["request-failed"]);
  assert.equal(JSON.stringify(result).includes("provider secret"), false);
});

test("benchmark journal persists validated profiles and ignores a torn final line", async () => {
  const directory = await mkdtemp(join(tmpdir(), "model-benchmark-"));
  const path = join(directory, "benchmarks.jsonl");
  try {
    const repository = new JsonlModelBenchmarkRepository(path);
    await repository.save([{
      providerId: "provider-a",
      modelId: "model-a",
      taskType: "coding",
      score: 91,
      benchmarkVersion: MODEL_BENCHMARK_VERSION,
      evaluatedAt: "2026-12-25T12:00:00.000Z"
    }]);
    await import("node:fs/promises").then(({ appendFile }) => appendFile(path, "{torn", "utf8"));
    const loaded = await new JsonlModelBenchmarkRepository(path).list();
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0]?.score, 91);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("benchmark journal rejects corrupt committed history", async () => {
  const directory = await mkdtemp(join(tmpdir(), "model-benchmark-corrupt-"));
  const path = join(directory, "benchmarks.jsonl");
  try {
    await import("node:fs/promises").then(({ writeFile }) => writeFile(path, "{bad json}\n", "utf8"));
    await assert.rejects(() => new JsonlModelBenchmarkRepository(path).list(), /corrupt at line 1/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
