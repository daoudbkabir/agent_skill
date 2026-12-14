import { randomUUID } from "node:crypto";
import { CapabilitySchema, SecurityError, type CapabilityGrant, type ToolAction } from "./types.js";

export class CapabilityPolicy {
  private readonly grants = new Map<string, CapabilityGrant>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  grant(input: {
    taskId: string;
    agentId: string;
    capability: string;
    grantedBy: string;
    expiresAt?: string | null;
  }): CapabilityGrant {
    const capability = CapabilitySchema.parse(input.capability);
    if (!input.taskId.trim() || !input.agentId.trim() || !input.grantedBy.trim()) {
      throw new Error("Task, agent, and grantor identifiers are required.");
    }
    const expiresAt = input.expiresAt ?? null;
    if (expiresAt && (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= this.now().getTime())) {
      throw new Error("Capability expiry must be a valid future timestamp.");
    }
    const grant: CapabilityGrant = {
      taskId: input.taskId,
      agentId: input.agentId,
      capability,
      grantedBy: input.grantedBy,
      grantedAt: this.now().toISOString(),
      expiresAt
    };
    this.grants.set(this.key(grant.taskId, grant.agentId, grant.capability), grant);
    return { ...grant };
  }

  revoke(taskId: string, agentId: string, capability: string): boolean {
    return this.grants.delete(this.key(taskId, agentId, CapabilitySchema.parse(capability)));
  }

  list(taskId: string, agentId: string): CapabilityGrant[] {
    return [...this.grants.values()]
      .filter((grant) => grant.taskId === taskId && grant.agentId === agentId)
      .map((grant) => ({ ...grant }));
  }

  assertAllowed(action: ToolAction): void {
    const grant = this.grants.get(this.key(action.taskId, action.agentId, action.capability));
    if (!grant) throw new SecurityError("Agent does not hold the required task-scoped capability.", "CAPABILITY_DENIED");
    if (grant.expiresAt && Date.parse(grant.expiresAt) <= this.now().getTime()) {
      this.grants.delete(this.key(action.taskId, action.agentId, action.capability));
      throw new SecurityError("The required capability grant has expired.", "CAPABILITY_DENIED");
    }
  }

  private key(taskId: string, agentId: string, capability: string): string {
    return `${taskId}\u0000${agentId}\u0000${capability}`;
  }
}
