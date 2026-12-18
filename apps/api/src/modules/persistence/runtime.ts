import { Pool } from "pg";
import { InMemoryTaskRepository, type TaskRepository } from "../tasks/repository.js";
import { ApprovalService, InMemoryApprovalRepository } from "../security/approvals.js";
import { CapabilityPolicy, InMemoryCapabilityGrantRepository } from "../security/capabilities.js";
import { InMemoryAuditLog } from "../security/audit.js";
import type { AuditLog, ApprovalRepository, CapabilityGrantRepository } from "../security/types.js";
import { PostgresTaskRepository } from "./postgres-task-repository.js";
import { PostgresApprovalRepository } from "./postgres-approval-repository.js";
import { PostgresAuditLog } from "./postgres-audit-log.js";
import { PostgresCapabilityGrantRepository } from "./postgres-capability-grant-repository.js";

export type PersistenceMode = "memory" | "postgresql" | "custom";
export interface TaskPersistence {
  repository: TaskRepository;
  approvalRepository: ApprovalRepository;
  approvals: ApprovalService;
  auditLog: AuditLog;
  capabilityGrantRepository: CapabilityGrantRepository;
  capabilities: CapabilityPolicy;
  mode: PersistenceMode;
  close(): Promise<void>;
}

export async function createTaskPersistence(databaseUrl?: string): Promise<TaskPersistence> {
  if (!databaseUrl) {
    const approvalRepository = new InMemoryApprovalRepository();
    const capabilityGrantRepository = new InMemoryCapabilityGrantRepository();
    return {
      repository: new InMemoryTaskRepository(), approvalRepository,
      approvals: new ApprovalService(approvalRepository), auditLog: new InMemoryAuditLog(),
      capabilityGrantRepository, capabilities: new CapabilityPolicy(capabilityGrantRepository),
      mode: "memory", close: async () => undefined
    };
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 10, connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000, statement_timeout: 15_000 });
  try {
    await pool.query("SELECT 1");
    const schema = await pool.query("SELECT to_regclass('public.agent_tasks') AS tasks, to_regclass('public.agent_approvals') AS approvals, to_regclass('public.agent_audit_events') AS audit, to_regclass('public.agent_capability_grants') AS grants, to_regclass('public.agent_schema_migrations') AS migrations");
    const migrationVersion = await pool.query("SELECT COALESCE(MAX(version), 0) AS version FROM agent_schema_migrations");
    const row = schema.rows[0];
    if (!row?.tasks || !row?.approvals || !row?.audit || !row?.grants || !row?.migrations || Number(migrationVersion.rows[0]?.version ?? 0) < 1) {
      throw new Error("PostgreSQL schema is incomplete. Run the API db:migrate command before starting the server.");
    }
    const approvalRepository = new PostgresApprovalRepository(pool);
    const capabilityGrantRepository = new PostgresCapabilityGrantRepository(pool);
    return {
      repository: new PostgresTaskRepository(pool), approvalRepository,
      approvals: new ApprovalService(approvalRepository), auditLog: new PostgresAuditLog(pool),
      capabilityGrantRepository, capabilities: new CapabilityPolicy(capabilityGrantRepository),
      mode: "postgresql", close: async () => { await pool.end(); }
    };
  } catch (error) { await pool.end().catch(() => undefined); throw error; }
}
