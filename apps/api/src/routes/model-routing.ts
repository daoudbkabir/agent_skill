import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ChatMessageSchema } from "../modules/models/types.js";
import { DiscoveredModelRouter } from "../modules/models/router.js";

const RoutedChatRequestSchema = z.object({
  taskType: z.enum(["general", "coding", "research", "reasoning", "writing", "analysis"]),
  messages: z.array(ChatMessageSchema).min(1).max(100),
  maxTokens: z.number().int().min(1).max(32_000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  refreshCatalog: z.boolean().default(false)
}).strict();

export async function registerModelRoutingRoutes(app: FastifyInstance, router: DiscoveredModelRouter): Promise<void> {
  app.get("/models/catalog", async (request) => {
    const forceRefresh = (request.query as { refresh?: string }).refresh === "true";
    return router.listModels(forceRefresh);
  });

  app.get("/models/routing/health", async () => ({
    providers: router.listProviderHealth()
  }));

  app.post("/models/chat", async (request, reply) => {
    const parsed = RoutedChatRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "INVALID_MODEL_REQUEST", details: parsed.error.flatten() });
    }
    try {
      const { refreshCatalog, ...chatInput } = parsed.data;
      if (refreshCatalog) await router.listModels(true);
      return await router.chat({
        taskType: chatInput.taskType,
        messages: chatInput.messages,
        ...(chatInput.maxTokens === undefined ? {} : { maxTokens: chatInput.maxTokens }),
        ...(chatInput.temperature === undefined ? {} : { temperature: chatInput.temperature })
      });
    } catch (error) {
      request.log.warn({ err: error }, "Discovered model routing failed");
      return reply.code(503).send({
        error: "MODEL_ROUTING_UNAVAILABLE",
        message: error instanceof Error ? error.message : "No discovered model could complete the request."
      });
    }
  });
}
