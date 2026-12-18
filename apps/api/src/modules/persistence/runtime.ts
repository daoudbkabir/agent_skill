import { Pool } from "pg";
import { InMemoryTaskRepository, type TaskRepository } from "../tasks/repository.js";
import { ApprovalService, InMemoryApprovalRepository } from "../security/approvals.js";
import { InMemoryAuditLog } from "../security/audit.js";
import type { AuditLog, ApprovalRepository } from "../security/types.js";
import { PostgresTaskRepository } from "./postgres-task-repository.js";
import { PostgresApprovalRepository } from "./postgres-approval-repository.js";
import { PostgresAuditLog } from "./postgres-audit-log.js";

export type PersistenceMode = "memory" | "postgresql" | "custom";
export interface TaskPersistence {
  repository: TaskRepository;
  approvalRepository: ApprovalRepository;
  approvals: ApprovalService;
  auditLog: AuditLog;
  mode: PersistenceMode;
  close(): Promise<void>;
}

export async function createTaskPersistence(databaseUrl?: string): Promise<TaskPersistence> {
  if (!databaseUrl) {
    const approvalRepository = new InMemoryApprovalRepository();
    return { repository: new InMemoryTaskRepository(), approvalRepository,
      approvals: new ApprovalService(approvalRepository), auditLog: new InMemoryAuditLog(),
      mode: "memory", close: async () => undefined };
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 10, connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000, statement_timeout: 15_000 });
  try {
    await pool.query("SELECT 1");
    const schema = await pool.query("SELECT to_regclass('public.agent_tasks') AS tasks, to_regclass('public.agent_approvals') AS approvals, to_regclass('public.agent_audit_events') AS audit");
    const row = schema.rows[0];
    if (!row?.tasks || !row?.approvals || !row?.audit) {
      throw new Error("PostgreSQL schema is incomplete. Run the API db:migrate command before starting the server.");
    }
    const approvalRepository = new PostgresApprovalRepository(pool);
    return { repository: new PostgresTaskRepository(pool), approvalRepository,
      approvals: new ApprovalService(approvalRepository), auditLog: new PostgresAuditLog(pool),
      mode: "postgresql", close: async () => { await pool.end(); } };
  } catch (error) { await pool.end().catch(() => undefined); throw error; }
}
