import type { FastifyInstance } from "fastify";
import { ModelDiscovery } from "../modules/models/discovery.js";
import { ModelGateway } from "../modules/models/gateway.js";

export async function registerModelCatalogRoutes(
  app: FastifyInstance,
  discovery: ModelDiscovery,
  gateway: ModelGateway
): Promise<void> {
  app.get("/models/providers", async () => ({
    providers: gateway.listProviders(),
    health: gateway.getProviderHealth()
  }));

  app.post("/models/discover", async () => ({
    results: await discovery.discoverAll()
  }));
}
