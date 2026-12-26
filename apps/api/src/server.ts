import Fastify from "fastify";
import { join } from "node:path";
import { config } from "./config.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerTaskRoutes } from "./routes/tasks.js";
import { registerPlanningRoutes } from "./routes/planning.js";
import { registerModelCatalogRoutes } from "./routes/model-catalog.js";
import { registerModelRoutingRoutes } from "./routes/model-routing.js";
import { registerModelBenchmarkRoutes } from "./routes/model-benchmark.js";
import { JsonlTaskRepository } from "./modules/tasks/durable-repository.js";
import { TaskOrchestrator } from "./modules/tasks/orchestrator.js";
import { TaskPlanner } from "./modules/tasks/planner.js";
import { ModelGateway } from "./modules/models/gateway.js";
import { loadModelGatewayConfig } from "./modules/models/config.js";
import { ModelDiscovery } from "./modules/models/discovery.js";
import { DiscoveredModelRouter } from "./modules/models/router.js";
import { JsonlModelBenchmarkRepository } from "./modules/models/benchmark.js";
import { loadModelDiscoveryConfig } from "./modules/models/discovery-config.js";
import type { AgentHandler } from "./modules/tasks/types.js";

export interface ServerOptions {
  dataDir?: string;
  agentHandler?: AgentHandler;
}

export async function buildServer(options: ServerOptions = {}) {
  const app = Fastify({
    logger: { level: config.LOG_LEVEL },
    trustProxy: false,
    bodyLimit: 1_048_576
  });

  const dataDir = options.dataDir ?? config.DATA_DIR;
  const repository = await JsonlTaskRepository.open(join(dataDir, "tasks.jsonl"));
  const modelGateway = new ModelGateway(loadModelGatewayConfig());
  const discoveryConfig = loadModelDiscoveryConfig();
  const modelDiscovery = new ModelDiscovery(discoveryConfig);
  const modelGatewayConfig = loadModelGatewayConfig();
  const benchmarkRepository = new JsonlModelBenchmarkRepository(join(dataDir, "model-benchmarks.jsonl"));
  const discoveredModelRouter = new DiscoveredModelRouter(
    discoveryConfig,
    modelGatewayConfig,
    process.env,
    fetch,
    300_000,
    benchmarkRepository
  );
  const planner = new TaskPlanner(modelGateway);
  const agentHandler: AgentHandler = options.agentHandler ?? (async (input) => {
    const result = await modelGateway.chat({
      messages: [
        {
          role: "system",
          content: [
            "You are a specialist agent in a persistent multi-agent project.",
            "Follow the assigned role precisely. Be factual, concise, and explicit about uncertainty.",
            "Do not claim that external actions were completed unless a tool result confirms them.",
            `Agent role: ${input.agent.id}`,
            `Agent instructions: ${input.agent.instruction}`,
            `Shared project context: ${JSON.stringify(input.sharedContext)}`
          ].join("\n\n")
        },
        { role: "user", content: input.prompt }
      ]
    });
    return {
      output: result.content,
      contextUpdates: { [`agent.${input.agent.id}.model`]: `${result.providerId}/${result.model}` },
      metadata: {
        providerId: result.providerId,
        model: result.model,
        ...(result.attemptedProviders === undefined ? {} : { attemptedProviders: result.attemptedProviders }),
        ...(result.fallbackCount === undefined ? {} : { fallbackCount: result.fallbackCount }),
        ...(result.usage?.promptTokens === undefined ? {} : { promptTokens: result.usage.promptTokens }),
        ...(result.usage?.completionTokens === undefined ? {} : { completionTokens: result.usage.completionTokens }),
        ...(result.usage?.totalTokens === undefined ? {} : { totalTokens: result.usage.totalTokens })
      }
    };
  });
  const orchestrator = new TaskOrchestrator(repository, agentHandler);

  await registerHealthRoutes(app);
  await registerTaskRoutes(app, orchestrator);
  await registerPlanningRoutes(app, planner, orchestrator);
  await registerModelCatalogRoutes(app, modelDiscovery, modelGateway);
  await registerModelRoutingRoutes(app, discoveredModelRouter);
  await registerModelBenchmarkRoutes(app, discoveryConfig, modelGatewayConfig, benchmarkRepository);
  return app;
}

async function main(): Promise<void> {
  if (!["127.0.0.1", "localhost", "::1"].includes(config.HOST)) {
    throw new Error("Unauthenticated task and model routes must remain bound to loopback. Remote access requires authentication first.");
  }
  const app = await buildServer();
  try {
    await app.listen({ host: config.HOST, port: config.PORT });
  } catch (error) {
    app.log.error(error);
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
