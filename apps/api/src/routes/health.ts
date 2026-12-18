import type { FastifyInstance } from "fastify";

export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health", async () => ({
    status: "ok",
    service: "agent-skill-api",
    persistence: app.persistenceMode,
    timestamp: new Date().toISOString()
  }));
}
