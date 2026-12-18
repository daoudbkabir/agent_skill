import Fastify from "fastify";
import { config } from "./config.js";
import type { TaskRepository } from "./modules/tasks/repository.js";
import { ApprovalService, InMemoryApprovalRepository } from "./modules/security/approvals.js";
import { InMemoryAuditLog } from "./modules/security/audit.js";
import type { AuditLog, ApprovalRepository, CapabilityGrantRepository } from "./modules/security/types.js";
import { CapabilityPolicy, InMemoryCapabilityGrantRepository } from "./modules/security/capabilities.js";
import { createTaskPersistence } from "./modules/persistence/runtime.js";
import { registerHealthRoutes } from "./routes/health.js";

export interface BuildServerOptions {
  taskRepository?: TaskRepository;
  approvalRepository?: ApprovalRepository;
  auditLog?: AuditLog;
  capabilityGrantRepository?: CapabilityGrantRepository;
  databaseUrl?: string;
}

export async function buildServer(options: BuildServerOptions = {}) {
  let persistence;
  if (options.taskRepository) {
    const approvalRepository = options.approvalRepository ?? new InMemoryApprovalRepository();
    persistence = {
      repository: options.taskRepository,
      approvalRepository,
      approvals: new ApprovalService(approvalRepository),
      auditLog: options.auditLog ?? new InMemoryAuditLog(),
      capabilityGrantRepository: options.capabilityGrantRepository ?? new InMemoryCapabilityGrantRepository(),
      capabilities: new CapabilityPolicy(options.capabilityGrantRepository ?? new InMemoryCapabilityGrantRepository()),
      mode: "custom" as const,
      close: async () => undefined
    };
  } else {
    persistence = await createTaskPersistence(options.databaseUrl ?? config.DATABASE_URL);
  }

  const app = Fastify({ logger: { level: config.LOG_LEVEL }, trustProxy: false, bodyLimit: 1_048_576 });
  app.decorate("taskRepository", persistence.repository);
  app.decorate("persistenceMode", persistence.mode);
  app.decorate("approvalRepository", persistence.approvalRepository);
  app.decorate("approvalService", persistence.approvals);
  app.decorate("auditLog", persistence.auditLog);
  app.decorate("capabilityGrantRepository", persistence.capabilityGrantRepository);
  app.decorate("capabilityPolicy", persistence.capabilities);
  app.addHook("onClose", async () => persistence.close());

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff")
      .header("X-Frame-Options", "DENY")
      .header("Referrer-Policy", "no-referrer")
      .header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
      .header("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
      .header("Cache-Control", "no-store");
    return payload;
  });

  try {
    await registerHealthRoutes(app);
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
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
if (import.meta.url === "file://" + process.argv[1]) await main();
