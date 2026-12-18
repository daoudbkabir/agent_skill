import { CapabilitySchema, SecurityError, type CapabilityGrant, type CapabilityGrantRepository, type ToolAction } from "./types.js";

export class InMemoryCapabilityGrantRepository implements CapabilityGrantRepository {
  private readonly grants = new Map<string, CapabilityGrant>();
  async grant(record: CapabilityGrant): Promise<CapabilityGrant> {
    this.grants.set(this.key(record.taskId, record.agentId, record.capability), structuredClone(record));
    return structuredClone(record);
  }
  async revoke(taskId: string, agentId: string, capability: string): Promise<boolean> {
    return this.grants.delete(this.key(taskId, agentId, capability));
  }
  async get(taskId: string, agentId: string, capability: string): Promise<CapabilityGrant | null> {
    const record = this.grants.get(this.key(taskId, agentId, capability));
    return record ? structuredClone(record) : null;
  }
  async list(taskId: string, agentId: string): Promise<CapabilityGrant[]> {
    return [...this.grants.values()].filter((grant) => grant.taskId === taskId && grant.agentId === agentId)
      .map((grant) => structuredClone(grant));
  }
  private key(taskId: string, agentId: string, capability: string): string {
    return `${taskId}\u0000${agentId}\u0000${capability}`;
  }
}

export class CapabilityPolicy {
  constructor(
    private readonly repository: CapabilityGrantRepository = new InMemoryCapabilityGrantRepository(),
    private readonly now: () => Date = () => new Date()
  ) {}

  async grant(input: {
    taskId: string; agentId: string; capability: string; grantedBy: string; expiresAt?: string | null;
  }): Promise<CapabilityGrant> {
    const capability = CapabilitySchema.parse(input.capability);
    if (!input.taskId.trim() || !input.agentId.trim() || !input.grantedBy.trim()) {
      throw new Error("Task, agent, and grantor identifiers are required.");
    }
    const expiresAt = input.expiresAt ?? null;
    if (expiresAt && (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= this.now().getTime())) {
      throw new Error("Capability expiry must be a valid future timestamp.");
    }
    return this.repository.grant({
      taskId: input.taskId, agentId: input.agentId, capability, grantedBy: input.grantedBy,
      grantedAt: this.now().toISOString(), expiresAt
    });
  }

  async revoke(taskId: string, agentId: string, capability: string): Promise<boolean> {
    return this.repository.revoke(taskId, agentId, CapabilitySchema.parse(capability));
  }

  async list(taskId: string, agentId: string): Promise<CapabilityGrant[]> {
    return this.repository.list(taskId, agentId);
  }

  async assertAllowed(action: ToolAction): Promise<void> {
    const grant = await this.repository.get(action.taskId, action.agentId, action.capability);
    if (!grant) throw new SecurityError("Agent does not hold the required task-scoped capability.", "CAPABILITY_DENIED");
    if (grant.expiresAt && Date.parse(grant.expiresAt) <= this.now().getTime()) {
      await this.repository.revoke(action.taskId, action.agentId, action.capability);
      throw new SecurityError("The required capability grant has expired.", "CAPABILITY_DENIED");
    }
  }
}
