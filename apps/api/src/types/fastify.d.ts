import "fastify";
import type { TaskRepository } from "../modules/tasks/repository.js";
import type { PersistenceMode } from "../modules/persistence/runtime.js";
import type { ApprovalService } from "../modules/security/approvals.js";
import type { ApprovalRepository, AuditLog, CapabilityGrantRepository } from "../modules/security/types.js";
import type { CapabilityPolicy } from "../modules/security/capabilities.js";

declare module "fastify" {
  interface FastifyInstance {
    taskRepository: TaskRepository;
    persistenceMode: PersistenceMode;
    approvalRepository: ApprovalRepository;
    approvalService: ApprovalService;
    auditLog: AuditLog;
    capabilityGrantRepository: CapabilityGrantRepository;
    capabilityPolicy: CapabilityPolicy;
  }
}
