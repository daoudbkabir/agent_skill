import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ModelDiscovery, type ModelDiscoveryConfig } from "../modules/models/discovery.js";
import { ModelGateway } from "../modules/models/gateway.js";
import { ModelGatewayConfigSchema, type ModelGatewayConfig } from "../modules/models/types.js";
import {
  JsonlModelBenchmarkRepository,
  ModelBenchmarkRunner
} from "../modules/models/benchmark.js";

const BenchmarkRequestSchema = z.object({
  providerId: z.string().min(1).max(64),
  modelId: z.string().min(1).max(200)
}).strict();

export async function registerModelBenchmarkRoutes(
  app: FastifyInstance,
  discoveryConfig: ModelDiscoveryConfig,
  gatewayConfig: ModelGatewayConfig,
  repository: JsonlModelBenchmarkRepository,
  environment: NodeJS.ProcessEnv = process.env,
  request: typeof fetch = fetch
): Promise<void> {
  const discovery = new ModelDiscovery(discoveryConfig, environment, request);

  app.get("/models/benchmarks", async () => ({ profiles: await repository.list() }));

  app.post("/models/benchmark", async (requestContext, reply) => {
    const parsed = BenchmarkRequestSchema.safeParse(requestContext.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "INVALID_BENCHMARK_REQUEST", details: parsed.error.flatten() });
    }

    const provider = discoveryConfig.providers.find((item) => item.id === parsed.data.providerId && item.enabled);
    if (!provider) {
      return reply.code(404).send({ error: "BENCHMARK_PROVIDER_NOT_FOUND" });
    }

    try {
      const catalogs = await discovery.discoverAll();
      const catalog = catalogs.find((item) => item.providerId === provider.id && item.status === "ok");
      const model = catalog?.models.find((item) => item.modelId === parsed.data.modelId);
      if (!model) return reply.code(404).send({ error: "BENCHMARK_MODEL_NOT_FOUND" });
      if (model.tier === "paid" && !gatewayConfig.allowPaidProviders) {
        return reply.code(403).send({ error: "PAID_MODEL_BENCHMARK_DISABLED" });
      }

      const runner = new ModelBenchmarkRunner((providerId, modelId) => {
        const selectedProvider = discoveryConfig.providers.find((item) => item.id === providerId);
        if (!selectedProvider) throw new Error("Benchmark provider configuration disappeared.");
        const modelConfig = ModelGatewayConfigSchema.parse({
          ...gatewayConfig,
          providers: [{
            id: selectedProvider.id,
            baseUrl: selectedProvider.baseUrl,
            model: modelId,
            ...(selectedProvider.apiKeyEnv ? { apiKeyEnv: selectedProvider.apiKeyEnv } : {}),
            tier: model.tier,
            enabled: true,
            priority: selectedProvider.priority
          }]
        });
        const gateway = new ModelGateway(modelConfig, environment, request);
        return (input) => gateway.chat(input);
      });

      const result = await runner.run(provider.id, model.modelId);
      await repository.save(result.profiles);
      return result;
    } catch (error) {
      requestContext.log.warn({ err: error }, "Model benchmark failed");
      return reply.code(503).send({
        error: "MODEL_BENCHMARK_FAILED",
        message: error instanceof Error ? error.message : "Benchmark could not be completed."
      });
    }
  });
}
