import type { SecureToolExecutor } from "../security/index.js";
import { WorkerManager, WorkerError } from "../workers/manager.js";
import { WorkspaceManager } from "./workspace.js";

export class WorkspaceWorkerSession {
  private readonly taskLocks = new Map<string, Promise<void>>();

  constructor(private readonly workspaces: WorkspaceManager, private readonly workers: WorkerManager) {}

  async startTask(taskId: string): Promise<string> {
    return this.withTaskLock(taskId, async () => {
      // An already assigned workspace is idempotent. Do not attempt to register/assign it twice.
      if (this.workspaces.hasTask(taskId) && this.workers.hasAssignedWorkspace(taskId)) {
        return this.workspaces.workspaceForTask(taskId);
      }

      // Recover stale partial lifecycle state before creating a new workspace.
      if (this.workers.hasAssignedWorkspace(taskId) || this.workers.hasTaskWorker(taskId)) await this.workers.terminateTask(taskId);
      if (this.workspaces.hasTask(taskId)) await this.workspaces.cleanupTask(taskId);

      const workspace = await this.workspaces.create(taskId);
      try {
        this.workers.registerServerWorkspace(taskId, workspace);
        this.workers.assignWorkspace(taskId, workspace);
        return workspace;
      } catch (error) {
        await this.workers.terminateTask(taskId).catch(() => undefined);
        await this.workspaces.cleanupTask(taskId).catch(() => undefined);
        throw error;
      }
    });
  }

  async stopAll(): Promise<void> {
    for (const taskId of this.workspaces.taskIds()) await this.stopTask(taskId);
  }

  async stopTask(taskId: string): Promise<void> {
    return this.withTaskLock(taskId, async () => {
      await this.workers.terminateTask(taskId);
      await this.workspaces.cleanupTask(taskId);
    });
  }

  private async withTaskLock<T>(taskId: string, action: () => Promise<T>): Promise<T> {
    if (!taskId.trim()) throw new WorkerError("Task ID is required for workspace lifecycle operations.", "WORKSPACE_NOT_ASSIGNED");
    const previous = this.taskLocks.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    this.taskLocks.set(taskId, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.taskLocks.get(taskId) === tail) this.taskLocks.delete(taskId);
    }
  }
}

export function registerWorkspaceTools(executor: SecureToolExecutor, manager: WorkerManager, workspaces: WorkspaceManager): void {
  const assignedWorkspace = (taskId: string): void => { workspaces.workspaceForTask(taskId); };
  executor.registerTool("filesystem.read", async (args, context) => {
    assignedWorkspace(context.taskId);
    return manager.run({ taskId: context.taskId, operation: "filesystem.read", input: { path: String(args.path ?? "") }, ...(context.signal ? { signal: context.signal } : {}) });
  });
  executor.registerTool("filesystem.write", async (args, context) => {
    assignedWorkspace(context.taskId);
    return manager.run({ taskId: context.taskId, operation: "filesystem.write", input: { path: String(args.path ?? ""), content: String(args.content ?? "") }, ...(context.signal ? { signal: context.signal } : {}) });
  });
  executor.registerTool("filesystem.list", async (args, context) => {
    assignedWorkspace(context.taskId);
    return manager.run({ taskId: context.taskId, operation: "filesystem.list", input: { path: String(args.path ?? ".") }, ...(context.signal ? { signal: context.signal } : {}) });
  });
}