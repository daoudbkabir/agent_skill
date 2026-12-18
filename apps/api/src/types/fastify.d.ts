import "fastify";
import type { TaskRepository } from "../modules/tasks/repository.js";
import type { PersistenceMode } from "../modules/persistence/runtime.js";
import type { ApprovalService } from "../modules/security/approvals.js";
import type { ApprovalRepository, AuditLog } from "../modules/security/types.js";

declare module "fastify" {
  interface FastifyInstance {
    taskRepository: TaskRepository;
    persistenceMode: PersistenceMode;
    approvalRepository: ApprovalRepository;
    approvalService: ApprovalService;
    auditLog: AuditLog;
  }
}
