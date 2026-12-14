import { ApprovalService, CapabilityPolicy, InMemoryApprovalRepository, InMemoryAuditLog, SecureToolExecutor } from "../security/index.js";
import { registerBrowserTools } from "../browser/index.js";
import { WorkerManager, type WorkerManagerOptions } from "./manager.js";
import { WorkspaceManager, WorkspaceWorkerSession, registerWorkspaceTools } from "../workspace/index.js";

export interface WorkerRuntimeOptions extends Omit<WorkerManagerOptions, "workspaceRoot"> {
  workspaceRoot: string;
  maxWorkspaceFiles?: number;
}

export function createWorkerRuntime(options: WorkerRuntimeOptions) {
  if (!options.workspaceRoot.trim()) throw new Error("A dedicated workspace root is required.");

  const { maxWorkspaceFiles, ...workerOptions } = options;
  const workers = new WorkerManager({ ...workerOptions, workspaceRoot: options.workspaceRoot });
  const workspaces = new WorkspaceManager({
    rootDir: options.workspaceRoot,
    ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }),
    ...(options.maxWorkspaceFiles === undefined ? {} : { maxFiles: options.maxWorkspaceFiles })
  });
  const session = new WorkspaceWorkerSession(workspaces, workers);
  const capabilities = new CapabilityPolicy();
  const approvals = new ApprovalService(new InMemoryApprovalRepository());
  const audit = new InMemoryAuditLog();
  const executor = new SecureToolExecutor(capabilities, approvals, audit);

  registerWorkspaceTools(executor, workers, workspaces);
  registerBrowserTools(executor, workers);

  return {
    workers,
    workspaces,
    session,
    capabilities,
    approvals,
    audit,
    executor,
    shutdown: async () => { await session.stopAll(); await workers.shutdown(); }
  };
}
