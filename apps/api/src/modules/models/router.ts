import { ModelDiscovery, rankModels, type DiscoveredModel, type ModelBenchmarkProfile, type ModelDiscoveryConfig } from "./discovery.js";
import { ModelGateway } from "./gateway.js";
import { MODEL_BENCHMARK_VERSION } from "./benchmark.js";
import { ModelGatewayConfigSchema, type ChatMessage, type ChatResult, type ModelGatewayConfig } from "./types.js";

export interface RoutedChatInput {
  taskType: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
}

export interface RoutedChatResult extends ChatResult {
  selection: {
    taskType: string;
    basis: "provider-metadata" | "benchmark";
    benchmarkScore: number | null;
    benchmarkVersion: string | null;
    catalogRefreshedAt: string;
  };
}

/**
 * Refreshes provider catalogs on a bounded TTL and routes through a model
 * discovered from an explicitly configured provider. Metadata-only ranking is
 * labelled honestly; this class does not pretend to benchmark model quality.
 */
export class DiscoveredModelRouter {
  private readonly discovery: ModelDiscovery;
  private cachedModels: DiscoveredModel[] = [];
  private refreshedAt: string | null = null;
  private expiresAt = 0;
  private refreshInFlight: Promise<DiscoveredModel[]> | null = null;

  constructor(
    private readonly discoveryConfig: ModelDiscoveryConfig,
    private readonly gatewayConfig: ModelGatewayConfig,
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly request: typeof fetch = fetch,
    private readonly cacheTtlMs = 300_000,
    private readonly benchmarkRepository?: { list(): Promise<ModelBenchmarkProfile[]> }
  ) {
    this.discovery = new ModelDiscovery(discoveryConfig, environment, request);
  }

  async listModels(forceRefresh = false): Promise<{ models: DiscoveredModel[]; refreshedAt: string | null }> {
    const models = await this.getModels(forceRefresh);
    return { models: [...models], refreshedAt: this.refreshedAt };
  }

  async chat(input: RoutedChatInput): Promise<RoutedChatResult> {
    const models = await this.getModels();
    const storedBenchmarks = this.benchmarkRepository ? await this.benchmarkRepository.list() : [];
    const benchmarks = storedBenchmarks.filter((profile) => profile.benchmarkVersion === MODEL_BENCHMARK_VERSION);
    const ranked = rankModels(models, input.taskType, benchmarks, this.gatewayConfig.allowPaidProviders);
    if (ranked.length === 0) {
      throw new Error("No eligible discovered model is available. Configure an enabled provider and verify its catalog; paid models remain disabled by default.");
    }

    let lastError: unknown;
    for (const candidate of ranked) {
      const provider = this.discoveryConfig.providers.find((item) => item.id === candidate.model.providerId && item.enabled);
      if (!provider || (candidate.model.tier === "paid" && !this.gatewayConfig.allowPaidProviders)) continue;

      try {
        const gatewayConfig = ModelGatewayConfigSchema.parse({
          ...this.gatewayConfig,
          providers: [{
            id: provider.id,
            baseUrl: provider.baseUrl,
            model: candidate.model.modelId,
            ...(provider.apiKeyEnv ? { apiKeyEnv: provider.apiKeyEnv } : {}),
            tier: candidate.model.tier,
            enabled: true,
            priority: provider.priority
          }]
        });
        const gateway = new ModelGateway(gatewayConfig, this.environment, this.request);
        const result = await gateway.chat({
          messages: input.messages,
          ...(input.maxTokens === undefined ? {} : { maxTokens: input.maxTokens }),
          ...(input.temperature === undefined ? {} : { temperature: input.temperature })
        });
        return {
          ...result,
          selection: {
            taskType: input.taskType,
            basis: candidate.selectionBasis,
            benchmarkScore: candidate.benchmarkScore,
            benchmarkVersion: candidate.benchmarkVersion,
            catalogRefreshedAt: this.refreshedAt ?? new Date().toISOString()
          }
        };
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(lastError instanceof Error ? lastError.message : "Every eligible discovered model failed.");
  }

  private async getModels(forceRefresh = false): Promise<DiscoveredModel[]> {
    if (!forceRefresh && Date.now() < this.expiresAt) return this.cachedModels;
    if (this.refreshInFlight) return this.refreshInFlight;

    this.refreshInFlight = (async () => {
      const results = await this.discovery.discoverAll();
      this.cachedModels = results.flatMap((result) => result.status === "ok" ? result.models : []);
      this.refreshedAt = new Date().toISOString();
      this.expiresAt = Date.now() + this.cacheTtlMs;
      return this.cachedModels;
    })();

    try {
      return await this.refreshInFlight;
    } finally {
      this.refreshInFlight = null;
    }
  }
}
