import { randomUUID } from "node:crypto";
import { CreateTaskSchema, type AgentHandler, type AgentSpec, type CreateTaskInput, type TaskRecord } from "./types.js";
import { TaskConflictError, TaskNotFoundError, type TaskRepository } from "./repository.js";

const now = (): string => new Date().toISOString();
const safeError = (error: unknown): string =>
  (error instanceof Error ? error.message : "Agent execution failed").slice(0, 1_000);

export class TaskOrchestrator {
  private readonly controllers = new Map<string, AbortController>();
  private readonly executions = new Map<string, Promise<TaskRecord>>();

  constructor(
    private readonly repository: TaskRepository,
    private readonly agentHandler: AgentHandler
  ) {}

  async create(input: CreateTaskInput): Promise<TaskRecord> {
    const parsed = CreateTaskSchema.parse(input);
    const timestamp = now();
    const task: TaskRecord = {
      id: randomUUID(),
      prompt: parsed.prompt,
      status: "queued",
      maxParallelAgents: parsed.maxParallelAgents,
      version: 0,
      createdAt: timestamp,
      updatedAt: timestamp,
      agents: parsed.agents.map((agent) => ({
        id: agent.id,
        instruction: agent.instruction,
        status: "pending",
        output: null,
        error: null,
        startedAt: null,
        finishedAt: null
      })),
      sharedContext: { ...parsed.initialContext },
      events: [{ id: randomUUID(), type: "task.created", at: timestamp, message: "Task queued." }]
    };
    return this.repository.create(task);
  }

  async get(taskId: string): Promise<TaskRecord> {
    const task = await this.repository.get(taskId);
    if (!task) throw new TaskNotFoundError(taskId);
    return task;
  }

  async list(limit?: number): Promise<TaskRecord[]> {
    return this.repository.list(limit);
  }

  execute(taskId: string): Promise<TaskRecord> {
    const existing = this.executions.get(taskId);
    if (existing) return existing;
    // Register cancellation synchronously, before executeOnce reaches its first await.
    const controller = new AbortController();
    this.controllers.set(taskId, controller);
    const execution = this.executeOnce(taskId, controller).finally(() => {
      this.executions.delete(taskId);
      this.controllers.delete(taskId);
    });
    this.executions.set(taskId, execution);
    return execution;
  }

  async retry(taskId: string): Promise<TaskRecord> {
    return this.repository.update(taskId, (current) => {
      if (current.status !== "failed") {
        throw new TaskConflictError(`Only failed tasks can be retried; current state is '${current.status}'.`);
      }
      const failedAgents = current.agents.filter((agent) => agent.status === "failed");
      if (failedAgents.length === 0) {
        throw new TaskConflictError("Failed task has no failed agents to retry.");
      }
      const timestamp = now();
      const retryEvents = failedAgents.map((agent) => ({
        id: randomUUID(),
        type: "agent.retry_queued",
        at: timestamp,
        agentId: agent.id,
        message: `Agent ${agent.id} queued for retry; completed agent outputs are preserved.`
      }));
      return {
        ...current,
        status: "queued",
        agents: current.agents.map((agent) => agent.status === "failed"
          ? { ...agent, status: "pending", error: null, startedAt: null, finishedAt: null, attemptId: undefined }
          : agent),
        events: [...current.events, {
          id: randomUUID(),
          type: "task.retry_queued",
          at: timestamp,
          message: `Retry queued for ${failedAgents.length} failed agent(s).`
        }, ...retryEvents]
      };
    });
  }

  async cancel(taskId: string): Promise<TaskRecord> {
    const task = await this.get(taskId);
    if (task.status === "completed" || task.status === "failed" || task.status === "cancelled") {
      throw new TaskConflictError(`Cannot cancel a task in state '${task.status}'.`);
    }
    const controller = this.controllers.get(taskId);
    if (controller) {
      controller.abort(new Error("Task cancelled by user."));
      // Wait for all active workers to observe the abort and persist their final states.
      // Returning immediately would expose a stale 'running' task to the caller.
      const execution = this.executions.get(taskId);
      if (execution) await execution;
      return this.get(taskId);
    }
    return this.repository.update(taskId, (current) => {
      if (current.status !== "queued") {
        throw new TaskConflictError(`Cannot cancel a task in state '${current.status}' without an active execution controller.`);
      }
      return {
        ...current,
        status: "cancelled",
        agents: current.agents.map((agent) => agent.status === "pending"
          ? { ...agent, status: "cancelled", finishedAt: now() }
          : agent),
        events: [...current.events, { id: randomUUID(), type: "task.cancelled", at: now(), message: "Task cancelled before execution." }]
      };
    });
  }

  private async executeOnce(taskId: string, controller: AbortController): Promise<TaskRecord> {
    const initial = await this.get(taskId);
    if (initial.status !== "queued") {
      throw new TaskConflictError(`Task must be queued before execution; current state is '${initial.status}'.`);
    }

    const started = await this.repository.update(taskId, (current) => {
      if (current.status !== "queued") {
        throw new TaskConflictError(`Task must remain queued before execution; current state is '${current.status}'.`);
      }
      if (controller.signal.aborted) {
        return {
          ...current,
          status: "cancelled",
          agents: current.agents.map((agent) => agent.status === "pending"
            ? { ...agent, status: "cancelled", finishedAt: now() }
            : agent),
          events: [...current.events, { id: randomUUID(), type: "task.cancelled", at: now(), message: "Task cancelled before execution started." }]
        };
      }
      return {
        ...current,
        status: "running",
        events: [...current.events, { id: randomUUID(), type: "task.started", at: now(), message: "Task execution started." }]
      };
    });
    if (started.status === "cancelled") return started;

    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (!controller.signal.aborted) {
        const index = nextIndex++;
        const task = await this.get(taskId);
        if (controller.signal.aborted) return;
        const agent = task.agents[index];
        if (!agent) return;
        // A recovered task can contain completed agents. Preserve their outputs and
        // continue with the first pending agent instead of running them twice.
        if (agent.status !== "pending") continue;
        // Reuse the key after a crash so downstream tools can deduplicate the
        // same logical attempt. A deliberate retry clears it and gets a new key.
        const attemptId = agent.attemptId ?? randomUUID();
        const claimed = await this.repository.update(taskId, (current) => {
          if (controller.signal.aborted) return current;
          const target = current.agents.find((item) => item.id === agent.id);
          if (!target || target.status !== "pending") return current;
          return {
            ...current,
            agents: current.agents.map((item) => item.id === agent.id
              ? { ...item, status: "running", startedAt: now(), attemptId }
              : item),
            events: [...current.events, { id: randomUUID(), type: "agent.started", at: now(), agentId: agent.id, message: `Agent ${agent.id} started.`, metadata: { attemptId } }]
          };
        });
        if (claimed.agents.find((item) => item.id === agent.id)?.status !== "running") return;

        const startedAt = Date.now();
        try {
          const current = await this.get(taskId);
          const result = await this.agentHandler({
            taskId,
            prompt: current.prompt,
            agent: { id: agent.id, instruction: agent.instruction } satisfies AgentSpec,
            sharedContext: { ...current.sharedContext },
            signal: controller.signal,
            idempotencyKey: attemptId
          });
          if (controller.signal.aborted) throw controller.signal.reason ?? new Error("Execution aborted.");
          await this.repository.update(taskId, (record) => ({
            ...record,
            agents: record.agents.map((item) => item.id === agent.id
              ? { ...item, status: "completed", output: result.output, finishedAt: now() }
              : item),
            sharedContext: { ...record.sharedContext, ...(result.contextUpdates ?? {}) },
            events: [...record.events, { id: randomUUID(), type: "agent.completed", at: now(), agentId: agent.id, message: `Agent ${agent.id} completed.`, metadata: { attemptId, latencyMs: Date.now() - startedAt, ...(result.metadata ?? {}) } }]
          }));
        } catch (error) {
          const cancelled = controller.signal.aborted;
          await this.repository.update(taskId, (record) => ({
            ...record,
            agents: record.agents.map((item) => item.id === agent.id
              ? { ...item, status: cancelled ? "cancelled" : "failed", error: cancelled ? null : safeError(error), finishedAt: now() }
              : item),
            events: [...record.events, {
              id: randomUUID(),
              type: cancelled ? "agent.cancelled" : "agent.failed",
              at: now(),
              agentId: agent.id,
              message: cancelled ? `Agent ${agent.id} cancelled.` : `Agent ${agent.id} failed.`,
              metadata: { attemptId, latencyMs: Date.now() - startedAt }
            }]
          }));
          if (cancelled) return;
        }
      }
    };

    const concurrency = Math.min(initial.maxParallelAgents, initial.agents.length);
    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    return this.repository.update(taskId, (current) => {
      const cancelled = controller.signal.aborted;
      const failed = current.agents.some((agent) => agent.status === "failed");
      const status = cancelled ? "cancelled" : failed ? "failed" : "completed";
      const pendingStatus = cancelled ? "cancelled" : "failed";
      return {
        ...current,
        status,
        agents: current.agents.map((agent) => agent.status === "pending"
          ? { ...agent, status: pendingStatus, finishedAt: now() }
          : agent),
        events: [...current.events, {
          id: randomUUID(),
          type: `task.${status}`,
          at: now(),
          message: `Task ${status}.`
        }]
      };
    });
  }
}
