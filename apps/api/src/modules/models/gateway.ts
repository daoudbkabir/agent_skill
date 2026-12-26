import { ChatRequestSchema, type ChatRequest, type ChatResult, type ModelGatewayConfig, type ModelProvider, type ProviderHealth } from "./types.js";

export class ModelGatewayError extends Error {
  constructor(message: string, readonly code: "NO_PROVIDER" | "PROVIDER_FAILURE" | "INVALID_RESPONSE") {
    super(message);
    this.name = "ModelGatewayError";
  }
}

class UpstreamError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = "UpstreamError";
  }
}

export class ModelGateway {
  private readonly health = new Map<string, ProviderHealth>();

  constructor(
    private readonly config: ModelGatewayConfig,
    private readonly environment: NodeJS.ProcessEnv = process.env,
    private readonly request: typeof fetch = fetch
  ) {
    for (const provider of config.providers) {
      this.health.set(provider.id, {
        providerId: provider.id,
        consecutiveFailures: 0,
        circuitOpenUntil: null,
        lastError: null
      });
    }
  }

  listProviders(): Array<Pick<ModelProvider, "id" | "model" | "tier" | "enabled" | "priority">> {
    return this.config.providers.map(({ id, model, tier, enabled, priority }) => ({ id, model, tier, enabled, priority }));
  }

  getProviderHealth(): ProviderHealth[] {
    return [...this.health.values()].map((item) => ({ ...item }));
  }

  async chat(input: ChatRequest): Promise<ChatResult> {
    const parsed = ChatRequestSchema.parse(input);
    const providers = this.selectProviders(parsed.providerId);
    if (providers.length === 0) {
      throw new ModelGatewayError("No eligible model provider is configured. Paid providers are disabled by default.", "NO_PROVIDER");
    }

    let lastError = "All eligible model providers failed.";
    const attemptedProviders: string[] = [];
    for (const provider of providers) {
      const state = this.health.get(provider.id);
      if (state?.circuitOpenUntil && state.circuitOpenUntil > Date.now()) continue;
      if (state?.circuitOpenUntil && state.circuitOpenUntil <= Date.now()) {
        state.circuitOpenUntil = null;
        state.consecutiveFailures = 0;
      }

      if (!attemptedProviders.includes(provider.id)) attemptedProviders.push(provider.id);
      const attempts = this.config.maxRetriesPerProvider + 1;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          const result = await this.callProvider(provider, parsed);
          this.markSuccess(provider.id);
          return {
            ...result,
            attemptedProviders: [...attemptedProviders],
            fallbackCount: Math.max(0, attemptedProviders.length - 1)
          };
        } catch (error) {
          lastError = error instanceof Error ? error.message : "Unknown provider error.";
          this.markFailure(provider.id, lastError);
          if (!(error instanceof UpstreamError) || !error.retryable || attempt === attempts - 1) break;
        }
      }
    }
    throw new ModelGatewayError(lastError, "PROVIDER_FAILURE");
  }

  private selectProviders(requestedId?: string): ModelProvider[] {
    const eligible = this.config.providers.filter((provider) =>
      provider.enabled && (provider.tier === "free" || this.config.allowPaidProviders)
    );
    if (requestedId) {
      const requested = eligible.find((provider) => provider.id === requestedId);
      if (!requested) throw new ModelGatewayError("Requested provider is disabled, unavailable, or not approved for paid use.", "NO_PROVIDER");
      return [requested, ...eligible.filter((provider) => provider.id !== requested.id).sort((a, b) => a.priority - b.priority)];
    }
    return eligible.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier === "free" ? -1 : 1;
      return a.priority - b.priority;
    });
  }

  private async callProvider(provider: ModelProvider, input: ChatRequest): Promise<ChatResult> {
    const apiKey = provider.apiKeyEnv ? this.environment[provider.apiKeyEnv] : undefined;
    if (provider.apiKeyEnv && !apiKey) {
      throw new UpstreamError(`Provider '${provider.id}' is missing its configured credential environment variable.`, false);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("Provider request timed out.")), this.config.timeoutMs);
    try {
      const response = await this.request(`${provider.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {})
        },
        body: JSON.stringify({
          model: provider.model,
          messages: input.messages,
          ...(input.maxTokens === undefined ? {} : { max_tokens: input.maxTokens }),
          ...(input.temperature === undefined ? {} : { temperature: input.temperature })
        }),
        signal: controller.signal
      });

      if (!response.ok) {
        // Rate limits should fall through to another eligible provider, not hammer the same quota.
        const retryable = response.status === 408 || response.status === 409 || response.status >= 500;
        throw new UpstreamError(`Provider '${provider.id}' returned HTTP ${response.status}.`, retryable);
      }

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        throw new ModelGatewayError(`Provider '${provider.id}' returned invalid JSON.`, "INVALID_RESPONSE");
      }
      if (!payload || typeof payload !== "object") {
        throw new ModelGatewayError(`Provider '${provider.id}' returned an invalid response.`, "INVALID_RESPONSE");
      }
      const body = payload as {
        choices?: Array<{ message?: { content?: unknown } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      const content = body.choices?.[0]?.message?.content;
      if (typeof content !== "string") {
        throw new ModelGatewayError(`Provider '${provider.id}' response did not contain text content.`, "INVALID_RESPONSE");
      }
      const usage = body.usage;
      return {
        content,
        providerId: provider.id,
        model: provider.model,
        ...(usage ? { usage: {
          ...(usage.prompt_tokens === undefined ? {} : { promptTokens: usage.prompt_tokens }),
          ...(usage.completion_tokens === undefined ? {} : { completionTokens: usage.completion_tokens }),
          ...(usage.total_tokens === undefined ? {} : { totalTokens: usage.total_tokens })
        } } : {})
      };
    } catch (error) {
      if (error instanceof ModelGatewayError || error instanceof UpstreamError) throw error;
      const timedOut = controller.signal.aborted;
      throw new UpstreamError(timedOut ? `Provider '${provider.id}' timed out.` : `Provider '${provider.id}' network request failed.`, true);
    } finally {
      clearTimeout(timeout);
    }
  }

  private markSuccess(providerId: string): void {
    const state = this.health.get(providerId);
    if (!state) return;
    state.consecutiveFailures = 0;
    state.circuitOpenUntil = null;
    state.lastError = null;
  }

  private markFailure(providerId: string, message: string): void {
    const state = this.health.get(providerId);
    if (!state) return;
    state.consecutiveFailures += 1;
    state.lastError = message.slice(0, 300);
    if (state.consecutiveFailures >= this.config.circuitFailureThreshold) {
      state.circuitOpenUntil = Date.now() + this.config.circuitCooldownMs;
    }
  }
}
