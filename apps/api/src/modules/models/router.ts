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
    attemptedProviders: string[];
    fallbackCount: number;
  };
}

export interface RoutingProviderHealth {
  providerId: string;
  consecutiveFailures: number;
  circuitOpenUntil: string | null;
  lastError: string | null;
}

interface MutableProviderHealth {
  consecutiveFailures: number;
  circuitOpenUntil: number | null;
  lastError: string | null;
}

/**
 * Refreshes provider catalogs on a bounded TTL and routes through explicitly
 * configured providers. Provider failure state is shared across model attempts
 * so a failing provider is not retried on every request while its circuit is open.
 */
export class DiscoveredModelRouter {
  private readonly discovery: ModelDiscovery;
  private readonly providerHealth = new Map<string, MutableProviderHealth>();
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
    for (const provider of discoveryConfig.providers) {
      this.providerHealth.set(provider.id, {
        consecutiveFailures: 0,
        circuitOpenUntil: null,
        lastError: null
      });
    }
  }

  async listModels(forceRefresh = false): Promise<{ models: DiscoveredModel[]; refreshedAt: string | null }> {
    const models = await this.getModels(forceRefresh);
    return { models: [...models], refreshedAt: this.refreshedAt };
  }

  listProviderHealth(): RoutingProviderHealth[] {
    return [...this.providerHealth.entries()].map(([providerId, health]) => ({
      providerId,
      consecutiveFailures: health.consecutiveFailures,
      circuitOpenUntil: health.circuitOpenUntil === null ? null : new Date(health.circuitOpenUntil).toISOString(),
      lastError: health.lastError
    }));
  }

  async chat(input: RoutedChatInput): Promise<RoutedChatResult> {
    const models = await this.getModels();
    const storedBenchmarks = this.benchmarkRepository ? await this.benchmarkRepository.list() : [];
    const benchmarks = storedBenchmarks.filter((profile) => profile.benchmarkVersion === MODEL_BENCHMARK_VERSION);
    const ranked = rankModels(models, input.taskType, benchmarks, this.gatewayConfig.allowPaidProviders);
    if (ranked.length === 0) {
      throw new Error("No eligible discovered model is available. Configure an enabled provider and verify its catalog; paid models remain disabled by default.");
    }

    const attemptedProviders: string[] = [];
    let lastError: unknown;
    let skippedOpenCircuits = 0;

    for (const candidate of ranked) {
      const provider = this.discoveryConfig.providers.find((item) => item.id === candidate.model.providerId && item.enabled);
      if (!provider || (candidate.model.tier === "paid" && !this.gatewayConfig.allowPaidProviders)) continue;

      const health = this.providerHealth.get(provider.id);
      if (health?.circuitOpenUntil !== null && health?.circuitOpenUntil !== undefined) {
        if (health.circuitOpenUntil > Date.now()) {
          skippedOpenCircuits += 1;
          continue;
        }
        health.circuitOpenUntil = null;
        health.consecutiveFailures = 0;
      }

      attemptedProviders.push(provider.id);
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
        this.markProviderSuccess(provider.id);
        return {
          ...result,
          selection: {
            taskType: input.taskType,
            basis: candidate.selectionBasis,
            benchmarkScore: candidate.benchmarkScore,
            benchmarkVersion: candidate.benchmarkVersion,
            catalogRefreshedAt: this.refreshedAt ?? new Date().toISOString(),
            attemptedProviders,
            fallbackCount: Math.max(0, attemptedProviders.length - 1 + skippedOpenCircuits)
          }
        };
      } catch (error) {
        lastError = error;
        this.markProviderFailure(provider.id, error);
      }
    }

    if (attemptedProviders.length === 0 && skippedOpenCircuits > 0) {
      throw new Error("All eligible providers are temporarily circuit-open after recent failures. Wait for the cooldown or inspect provider health.");
    }
    throw new Error(lastError instanceof Error ? lastError.message : "Every eligible discovered model failed.");
  }

  private markProviderSuccess(providerId: string): void {
    const health = this.providerHealth.get(providerId);
    if (!health) return;
    health.consecutiveFailures = 0;
    health.circuitOpenUntil = null;
    health.lastError = null;
  }

  private markProviderFailure(providerId: string, error: unknown): void {
    const health = this.providerHealth.get(providerId);
    if (!health) return;
    health.consecutiveFailures += 1;
    const message = error instanceof Error ? error.message : "Provider request failed.";
    health.lastError = message.slice(0, 300);
    if (health.consecutiveFailures >= this.gatewayConfig.circuitFailureThreshold) {
      health.circuitOpenUntil = Date.now() + this.gatewayConfig.circuitCooldownMs;
    }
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
