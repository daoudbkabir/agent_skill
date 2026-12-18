import Fastify from "fastify";
import { config } from "./config.js";
import type { TaskRepository } from "./modules/tasks/repository.js";
import { ApprovalService, InMemoryApprovalRepository } from "./modules/security/approvals.js";
import { InMemoryAuditLog } from "./modules/security/audit.js";
import type { AuditLog, ApprovalRepository } from "./modules/security/types.js";
import { createTaskPersistence } from "./modules/persistence/runtime.js";
import { registerHealthRoutes } from "./routes/health.js";

export interface BuildServerOptions {
  taskRepository?: TaskRepository;
  approvalRepository?: ApprovalRepository;
  auditLog?: AuditLog;
  databaseUrl?: string;
}

export async function buildServer(options: BuildServerOptions = {}) {
  const persistence = options.taskRepository ? {
    repository: options.taskRepository,
    approvalRepository: options.approvalRepository ?? new InMemoryApprovalRepository(),
    auditLog: options.auditLog ?? new InMemoryAuditLog(),
    approvals: new ApprovalService(options.approvalRepository ?? new InMemoryApprovalRepository()),
    mode: "custom" as const, close: async () => undefined
  } : await createTaskPersistence(options.databaseUrl ?? config.DATABASE_URL);

  const app = Fastify({ logger: { level: config.LOG_LEVEL }, trustProxy: false, bodyLimit: 1_048_576 });
  app.decorate("taskRepository", persistence.repository);
  app.decorate("persistenceMode", persistence.mode);
  app.decorate("approvalRepository", persistence.approvalRepository);
  app.decorate("approvalService", persistence.approvals);
  app.decorate("auditLog", persistence.auditLog);
  app.addHook("onClose", async () => persistence.close());

  app.addHook("onSend", async (_request, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff").header("X-Frame-Options", "DENY")
      .header("Referrer-Policy", "no-referrer").header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
      .header("Content-Security-Policy", "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
      .header("Cache-Control", "no-store");
    return payload;
  });
  try { await registerHealthRoutes(app); return app; }
  catch (error) { await app.close(); throw error; }
}

async function main(): Promise<void> {
  const app = await buildServer();
  try { await app.listen({ host: config.HOST, port: config.PORT }); }
  catch (error) { app.log.error(error); process.exitCode = 1; await app.close(); }
}
if (import.meta.url === `file://${process.argv[1]}`) await main();
