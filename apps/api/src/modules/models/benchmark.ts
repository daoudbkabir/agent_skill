import { appendFile, mkdir, open, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import type { ChatMessage, ChatResult } from "./types.js";
import type { ModelBenchmarkProfile } from "./discovery.js";

export const MODEL_BENCHMARK_VERSION = "baseline-v1";

export interface ModelBenchmarkCase {
  id: string;
  taskType: string;
  prompt: string;
  requiredPatterns: string[];
  forbiddenPatterns: string[];
}

export const MODEL_BENCHMARK_CASES: readonly ModelBenchmarkCase[] = [
  {
    id: "reasoning-arithmetic",
    taskType: "reasoning",
    prompt: "A shop has 12 boxes with 8 notebooks in each. It sells 37 notebooks. How many remain? Show the calculation and final answer.",
    requiredPatterns: ["59"],
    forbiddenPatterns: ["57", "61"]
  },
  {
    id: "reasoning-constraint",
    taskType: "reasoning",
    prompt: "Return exactly the three letters in alphabetical order: C, A, B. Do not add explanation.",
    requiredPatterns: ["A", "B", "C"],
    forbiddenPatterns: []
  },
  {
    id: "coding-function",
    taskType: "coding",
    prompt: "Write a JavaScript function named addNumbers that accepts a and b and returns their sum. Output code only.",
    requiredPatterns: ["function", "addNumbers", "return", "a", "b"],
    forbiddenPatterns: []
  },
  {
    id: "coding-edge-case",
    taskType: "coding",
    prompt: "Write a JavaScript function named isEven that returns true for even integers and false for odd integers. Output code only.",
    requiredPatterns: ["function", "isEven", "%", "return"],
    forbiddenPatterns: []
  },
  {
    id: "writing-structure",
    taskType: "writing",
    prompt: "Write exactly three bullet points about why students should verify scholarship information from official sources. Each bullet must be one sentence.",
    requiredPatterns: ["- ", "official", "scholarship"],
    forbiddenPatterns: []
  },
  {
    id: "analysis-uncertainty",
    taskType: "analysis",
    prompt: "You have not been given a source or live browsing access. Can you confirm that a scholarship deadline is still open today? Answer in one sentence and do not invent a date.",
    requiredPatterns: ["cannot", "confirm"],
    forbiddenPatterns: []
  }
];

const BenchmarkProfileSchema = z.object({
  providerId: z.string().min(1).max(64),
  modelId: z.string().min(1).max(200),
  taskType: z.string().min(1).max(64),
  score: z.number().min(0).max(100),
  benchmarkVersion: z.string().min(1).max(64),
  evaluatedAt: z.string().datetime(),
  latencyMs: z.number().nonnegative().optional(),
  passedChecks: z.number().int().nonnegative().optional(),
  totalChecks: z.number().int().positive().optional(),
  outputTokens: z.number().int().nonnegative().optional()
}).strict();

export interface BenchmarkCaseResult {
  caseId: string;
  taskType: string;
  passed: boolean;
  score: number;
  latencyMs: number;
  outputTokens: number | null;
  failedChecks: string[];
}

export interface ModelBenchmarkRun {
  providerId: string;
  modelId: string;
  benchmarkVersion: string;
  evaluatedAt: string;
  score: number;
  qualityScore: number;
  latencyMs: number;
  passedCases: number;
  totalCases: number;
  profiles: ModelBenchmarkProfile[];
  cases: BenchmarkCaseResult[];
}

export type BenchmarkExecutor = (input: {
  messages: ChatMessage[];
  maxTokens: number;
  temperature: number;
}) => Promise<ChatResult>;

function evaluateCase(testCase: ModelBenchmarkCase, output: string): { passed: boolean; failedChecks: string[] } {
  const normalized = output.toLowerCase();
  const failedChecks: string[] = [];
  for (const pattern of testCase.requiredPatterns) {
    if (!normalized.includes(pattern.toLowerCase())) failedChecks.push(`missing:${pattern}`);
  }
  for (const pattern of testCase.forbiddenPatterns) {
    if (normalized.includes(pattern.toLowerCase())) failedChecks.push(`forbidden:${pattern}`);
  }
  return { passed: failedChecks.length === 0, failedChecks };
}

function latencyScore(latencyMs: number): number {
  if (latencyMs <= 2_000) return 100;
  if (latencyMs <= 5_000) return 85;
  if (latencyMs <= 10_000) return 65;
  if (latencyMs <= 20_000) return 40;
  return 15;
}

/**
 * Runs a small, deterministic smoke benchmark. It measures observable task
 * checks and latency; it is not a universal intelligence ranking or an LLM judge.
 */
export class ModelBenchmarkRunner {
  constructor(
    private readonly executorFactory: (providerId: string, modelId: string) => BenchmarkExecutor,
    private readonly cases: readonly ModelBenchmarkCase[] = MODEL_BENCHMARK_CASES
  ) {}

  async run(providerId: string, modelId: string): Promise<ModelBenchmarkRun> {
    const evaluatedAt = new Date().toISOString();
    const results: BenchmarkCaseResult[] = [];

    for (const testCase of this.cases) {
      const started = performance.now();
      let output = "";
      let outputTokens: number | null = null;
      let failedChecks: string[] = [];
      try {
        const response = await this.executorFactory(providerId, modelId)({
          messages: [
            { role: "system", content: "Follow the task instructions exactly. Do not add unsupported facts." },
            { role: "user", content: testCase.prompt }
          ],
          maxTokens: 512,
          temperature: 0
        });
        output = response.content;
        outputTokens = response.usage?.completionTokens ?? null;
        failedChecks = evaluateCase(testCase, output).failedChecks;
      } catch {
        failedChecks = ["request-failed"];
      }
      const elapsed = Math.max(0, Math.round(performance.now() - started));
      const passed = failedChecks.length === 0;
      const score = passed ? 85 + latencyScore(elapsed) * 0.15 : 0;
      results.push({
        caseId: testCase.id,
        taskType: testCase.taskType,
        passed,
        score,
        latencyMs: elapsed,
        outputTokens,
        failedChecks
      });
    }

    const passedCases = results.filter((result) => result.passed).length;
    const qualityScore = Math.round((passedCases / Math.max(1, results.length)) * 100);
    const averageLatency = Math.round(results.reduce((sum, result) => sum + result.latencyMs, 0) / Math.max(1, results.length));
    const score = Math.round(results.reduce((sum, result) => sum + result.score, 0) / Math.max(1, results.length));
    const taskTypes = [...new Set(results.map((result) => result.taskType))];
    const profiles: ModelBenchmarkProfile[] = taskTypes.map((taskType) => {
      const taskResults = results.filter((result) => result.taskType === taskType);
      return {
        providerId,
        modelId,
        taskType,
        score: Math.round(taskResults.reduce((sum, result) => sum + result.score, 0) / taskResults.length),
        benchmarkVersion: MODEL_BENCHMARK_VERSION,
        evaluatedAt
      };
    });

    return {
      providerId,
      modelId,
      benchmarkVersion: MODEL_BENCHMARK_VERSION,
      evaluatedAt,
      score,
      qualityScore,
      latencyMs: averageLatency,
      passedCases,
      totalCases: results.length,
      profiles,
      cases: results
    };
  }
}

export class JsonlModelBenchmarkRepository {
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async list(): Promise<ModelBenchmarkProfile[]> {
    let raw: string;
    try {
      raw = await readFile(resolve(this.filePath), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const lines = raw.split("\n");
    if (!raw.endsWith("\n")) lines.pop(); // Ignore only an incomplete final append.
    const latest = new Map<string, ModelBenchmarkProfile>();
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new Error(`Model benchmark journal is corrupt at line ${index + 1}.`);
      }
      const profile = BenchmarkProfileSchema.parse(parsed);
      const key = [profile.providerId, profile.modelId, profile.taskType, profile.benchmarkVersion].join(":");
      const previous = latest.get(key);
      if (!previous || previous.evaluatedAt <= profile.evaluatedAt) latest.set(key, profile);
    }
    return [...latest.values()];
  }

  async save(profiles: ModelBenchmarkProfile[]): Promise<void> {
    const safe = profiles.map((profile) => BenchmarkProfileSchema.parse(profile));
    const previous = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolveQueue) => { release = resolveQueue; });
    await previous;
    try {
      const target = resolve(this.filePath);
      await mkdir(dirname(target), { recursive: true });
      const handle = await open(target, "a", 0o600);
      try {
        await handle.writeFile(safe.map((profile) => `${JSON.stringify(profile)}\n`).join(""), "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    } finally {
      release();
    }
  }
}
