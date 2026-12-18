import { z } from "zod";

export const CapabilitySchema = z.string().min(3).max(128).regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/);
export const ToolActionSchema = z.object({
  taskId: z.string().min(1).max(128), agentId: z.string().min(1).max(64),
  toolId: z.string().min(1).max(128), capability: CapabilitySchema,
  arguments: z.record(z.string(), z.unknown()).default({})
}).strict();
export type ToolAction = z.infer<typeof ToolActionSchema>;

export const ApprovalStatusSchema = z.enum(["pending", "approved", "rejected", "expired", "cancelled", "consumed"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export interface ApprovalRecord {
  id: string; taskId: string; agentId: string; toolId: string; capability: string;
  actionDigest: string; status: ApprovalStatus; requestedAt: string; expiresAt: string;
  decidedAt: string | null; decidedBy: string | null; consumedAt: string | null;
  reason: string | null; version: number;
}

export interface ApprovalRepository {
  create(record: ApprovalRecord): Promise<ApprovalRecord>;
  get(id: string): Promise<ApprovalRecord | null>;
  list(taskId?: string): Promise<ApprovalRecord[]>;
  transition(id: string, allowed: ApprovalStatus[], update: (record: ApprovalRecord) => ApprovalRecord): Promise<ApprovalRecord>;
}

export interface AuditRecord {
  id: string; taskId: string; agentId: string; toolId: string; capability: string;
  actionDigest: string;
  outcome: "blocked" | "approval_required" | "approved" | "rejected" | "expired" | "cancelled" | "executed" | "failed" | "permission_allowed" | "permission_denied";
  actorId: string; at: string; approvalId: string | null; detail: string | null;
}

export interface AuditLog {
  append(input: Omit<AuditRecord, "id" | "at"> & { at?: string }): Promise<AuditRecord>;
  list(filters?: { taskId?: string; agentId?: string }): Promise<AuditRecord[]>;
}

export interface CapabilityGrant {
  taskId: string; agentId: string; capability: string; grantedBy: string;
  grantedAt: string; expiresAt: string | null;
}

export interface CapabilityGrantRepository {
  grant(record: CapabilityGrant): Promise<CapabilityGrant>;
  revoke(taskId: string, agentId: string, capability: string): Promise<boolean>;
  get(taskId: string, agentId: string, capability: string): Promise<CapabilityGrant | null>;
  list(taskId: string, agentId: string): Promise<CapabilityGrant[]>;
}
export interface ToolExecutionContext { taskId: string; agentId: string; toolId: string; signal?: AbortSignal; }
export type ToolHandler<T = unknown> = (args: Record<string, unknown>, context: ToolExecutionContext) => Promise<T>;

export class SecurityError extends Error {
  constructor(message: string, readonly code:
    | "INVALID_ACTION" | "CAPABILITY_DENIED" | "APPROVAL_REQUIRED" | "APPROVAL_NOT_FOUND"
    | "APPROVAL_MISMATCH" | "APPROVAL_NOT_APPROVED" | "APPROVAL_EXPIRED"
    | "APPROVAL_ALREADY_USED" | "APPROVAL_INVALID_TRANSITION" | "TOOL_NOT_FOUND") {
    super(message); this.name = "SecurityError";
  }
}
