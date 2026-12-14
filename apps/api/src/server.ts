import Fastify from "fastify";
import { config } from "./config.js";
import { registerHealthRoutes } from "./routes/health.js";

export async function buildServer() {
  const app = Fastify({
    logger: { level: config.LOG_LEVEL },
    trustProxy: false,
    bodyLimit: 1_048_576
  });

  await registerHealthRoutes(app);
  return app;
}

async function main(): Promise<void> {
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
