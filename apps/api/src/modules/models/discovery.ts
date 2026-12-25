import { z } from "zod";

export const ModelDiscoveryProviderSchema = z.object({
  id: z.string().min(1).max(64).regex(/^[a-zA-Z0-9._-]+$/),
  baseUrl: z.string().url(),
  apiKeyEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).optional(),
  tier: z.enum(["free", "paid"]),
  enabled: z.boolean().default(true),
  priority: z.number().int().min(0).max(10_000).default(100)
}).strict().superRefine((provider, context) => {
  const url = new URL(provider.baseUrl);
  const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Provider URLs must use HTTPS (HTTP is allowed only for localhost).", path: ["baseUrl"] });
  }
  if (url.username || url.password) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Credentials must not be embedded in provider URLs.", path: ["baseUrl"] });
  }
});

export const ModelDiscoveryConfigSchema = z.object({
  providers: z.array(ModelDiscoveryProviderSchema).max(30).default([]),
  timeoutMs: z.number().int().min(1_000).max(60_000).default(10_000)
}).strict().superRefine((config, context) => {
  const ids = config.providers.map((provider) => provider.id);
  if (new Set(ids).size !== ids.length) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Discovery provider IDs must be unique.", path: ["providers"] });
  }
});

export type ModelDiscoveryProvider = z.infer<typeof ModelDiscoveryProviderSchema>;
export type ModelDiscoveryConfig = z.infer<typeof ModelDiscoveryConfigSchema>;

export interface DiscoveredModel {
  providerId: string;
  modelId: string;
  tier: "free" | "paid";
  providerPriority: number;
  contextLength?: number;
  supportedParameters: string[];
  inputModalities: string[];
  outputModalities: string[];
  capabilities: string[];
  pricing?: { prompt: number; completion: number };
  metadataConfidence: "provider-reported" | "partial" | "unknown";
}

export interface ProviderDiscoveryResult {
  providerId: string;
  status: "ok" | "error" | "disabled";
  models: DiscoveredModel[];
  discoveredAt: string;
  error?: string;
}

export interface ModelBenchmarkProfile {
  providerId: string;
  modelId: string;
  taskType: string;
  score: number;
  benchmarkVersion: string;
  evaluatedAt: string;
}

export interface RankedModel {
  model: DiscoveredModel;
  benchmarkScore: number | null;
  benchmarkVersion: string | null;
  selectionBasis: "benchmark" | "provider-metadata";
}

type FetchLike = typeof fetch;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function asNumber(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function extractModels(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  const record = asRecord(payload);
  return record && Array.isArray(record.data) ? record.data : [];
}

function normalizeModel(provider: ModelDiscoveryProvider, raw: unknown): DiscoveredModel | null {
  const item = asRecord(raw);
  if (!item || typeof item.id !== "string" || !item.id.trim()) return null;

  const architecture = asRecord(item.architecture);
  const pricingRecord = asRecord(item.pricing);
  const contextLength = asNumber(item.context_length ?? item.contextLength);
  const promptPrice = pricingRecord ? asNumber(pricingRecord.prompt) : undefined;
  const completionPrice = pricingRecord ? asNumber(pricingRecord.completion) : undefined;
  const pricing = promptPrice !== undefined && completionPrice !== undefined
    ? { prompt: promptPrice, completion: completionPrice }
    : undefined;
  const hasReportedPricing = pricing !== undefined;
  const tier = hasReportedPricing && (pricing.prompt > 0 || pricing.completion > 0)
    ? "paid"
    : hasReportedPricing
      ? "free"
      : provider.tier;
  const supportedParameters = asStringArray(item.supported_parameters ?? item.supportedParameters);
  const inputModalities = architecture ? asStringArray(architecture.input_modalities) : [];
  const outputModalities = architecture ? asStringArray(architecture.output_modalities) : [];
  const capabilities = asStringArray(item.capabilities);

  const metadataConfidence = hasReportedPricing || contextLength !== undefined || supportedParameters.length > 0 || inputModalities.length > 0 || capabilities.length > 0
    ? "provider-reported"
    : item.id
      ? "partial"
      : "unknown";

  return {
    providerId: provider.id,
    modelId: item.id,
    tier,
    providerPriority: provider.priority,
    ...(contextLength === undefined ? {} : { contextLength }),
    supportedParameters,
    inputModalities,
    outputModalities,
    capabilities,
    ...(pricing === undefined ? {} : { pricing }),
    metadataConfidence
  };
}

export class ModelDiscovery {
  constructor(
    private readonly config: ModelDiscoveryConfig,
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly request: FetchLike = fetch
  ) {}

  async discoverAll(): Promise<ProviderDiscoveryResult[]> {
    const results: ProviderDiscoveryResult[] = [];
    for (const provider of this.config.providers) {
      if (!provider.enabled) {
        results.push({ providerId: provider.id, status: "disabled", models: [], discoveredAt: new Date().toISOString() });
        continue;
      }
      results.push(await this.discoverProvider(provider));
    }
    return results;
  }

  private async discoverProvider(provider: ModelDiscoveryProvider): Promise<ProviderDiscoveryResult> {
    const discoveredAt = new Date().toISOString();
    const apiKey = provider.apiKeyEnv ? this.environment[provider.apiKeyEnv] : undefined;
    if (provider.apiKeyEnv && !apiKey) {
      return { providerId: provider.id, status: "error", models: [], discoveredAt, error: "Configured provider credential is unavailable." };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await this.request(`${provider.baseUrl.replace(/\/+$/, "")}/models`, {
        method: "GET",
        headers: { accept: "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
        signal: controller.signal
      });
      if (!response.ok) {
        return { providerId: provider.id, status: "error", models: [], discoveredAt, error: `Model catalog returned HTTP ${response.status}.` };
      }
      const payload: unknown = await response.json();
      const models = extractModels(payload)
        .map((item) => normalizeModel(provider, item))
        .filter((item): item is DiscoveredModel => item !== null);
      return { providerId: provider.id, status: "ok", models, discoveredAt };
    } catch {
      return {
        providerId: provider.id,
        status: "error",
        models: [],
        discoveredAt,
        error: controller.signal.aborted ? "Model catalog request timed out." : "Model catalog request failed."
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

/**
 * Ranks discovered models without pretending that context length or provider
 * marketing labels prove intelligence. Verified task benchmarks take priority.
 * Paid models are excluded unless the caller explicitly allows them.
 */
export function rankModels(
  models: DiscoveredModel[],
  taskType: string,
  benchmarks: ModelBenchmarkProfile[] = [],
  allowPaid = false
): RankedModel[] {
  const eligible = models.filter((model) => {
    if (model.tier === "paid" && !allowPaid) return false;
    if (model.capabilities.length === 0) return true;
    return model.capabilities.includes(taskType) || model.capabilities.includes("general");
  });

  const ranked = eligible.map((model): RankedModel => {
    const profile = benchmarks
      .filter((item) => item.providerId === model.providerId && item.modelId === model.modelId && item.taskType === taskType)
      .sort((a, b) => b.evaluatedAt.localeCompare(a.evaluatedAt))[0];
    return {
      model,
      benchmarkScore: profile?.score ?? null,
      benchmarkVersion: profile?.benchmarkVersion ?? null,
      selectionBasis: profile ? "benchmark" : "provider-metadata"
    };
  });

  return ranked.sort((a, b) => {
    if (a.benchmarkScore !== null || b.benchmarkScore !== null) {
      if (a.benchmarkScore === null) return 1;
      if (b.benchmarkScore === null) return -1;
      if (a.benchmarkScore !== b.benchmarkScore) return b.benchmarkScore - a.benchmarkScore;
    }
    if (a.model.tier !== b.model.tier) return a.model.tier === "free" ? -1 : 1;
    if (a.model.providerPriority !== b.model.providerPriority) return a.model.providerPriority - b.model.providerPriority;
    return (b.model.contextLength ?? 0) - (a.model.contextLength ?? 0);
  });
}
