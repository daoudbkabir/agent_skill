import Fastify from "fastify";
import { config } from "./config.js";
import { registerHealthRoutes } from "./routes/health.js";

export async function buildServer() {
  const app = Fastify({
    logger: { level: config.LOG_LEVEL },
    trustProxy: false,
    bodyLimit: 1_048_576
  });

  // The API currently serves JSON health endpoints only. Keep browser-facing
  // content execution disabled until an authenticated web surface is introduced.
  app.addHook("onSend", async (_request, reply, payload) => {
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("X-Frame-Options", "DENY")
      .header("Referrer-Policy", "no-referrer")
      .header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
      .header("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
      .header("Cache-Control", "no-store");
    return payload;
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
    await app.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
