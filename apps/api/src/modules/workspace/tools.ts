import type { SecureToolExecutor } from "../security/index.js";
import { WorkerManager } from "../workers/manager.js";
import { WorkspaceManager } from "./workspace.js";

export class WorkspaceWorkerSession {
  constructor(private readonly workspaces: WorkspaceManager, private readonly workers: WorkerManager) {}

  async startTask(taskId: string): Promise<string> {
    const existed = this.workspaces.hasTask(taskId) && this.workers.hasTaskWorker(taskId);
    if (!existed && this.workspaces.hasTask(taskId)) await this.workspaces.cleanupTask(taskId);
    const workspace = existed ? this.workspaces.workspaceForTask(taskId) : await this.workspaces.create(taskId);
    try {
      this.workers.registerServerWorkspace(taskId, workspace);
      this.workers.assignWorkspace(taskId, workspace);
      return workspace;
    } catch (error) {
      if (!existed) await this.workspaces.cleanupTask(taskId);
      throw error;
    }
  }

  async stopTask(taskId: string): Promise<void> {
    await this.workers.terminateTask(taskId);
    await this.workspaces.cleanupTask(taskId);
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
