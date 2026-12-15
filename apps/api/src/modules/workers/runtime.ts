import { join, resolve } from "node:path";
import { ApprovalService, CapabilityPolicy, InMemoryApprovalRepository, InMemoryAuditLog, SecureToolExecutor } from "../security/index.js";
import { registerBrowserTools } from "../browser/index.js";
import { SkillAcquisitionService, SkillLifecycleService, FileSkillRegistry, GitHubSkillDiscovery } from "../skills/index.js";
import { WorkerManager, type WorkerManagerOptions } from "./manager.js";
import { WorkspaceManager, WorkspaceWorkerSession, registerWorkspaceTools } from "../workspace/index.js";

export interface WorkerRuntimeOptions extends Omit<WorkerManagerOptions, "workspaceRoot"> {
  workspaceRoot: string;
  skillRoot?: string;
  skillFetcher?: typeof fetch;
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
  const skillRoot = resolve(options.skillRoot ?? join(options.workspaceRoot, "..", "skills"));
  const skillRegistry = new FileSkillRegistry(join(skillRoot, "registry.json"));
  const skillAcquisition = new SkillAcquisitionService(skillRegistry, join(skillRoot, "installed"), process.env.GITHUB_TOKEN, options.skillFetcher ?? fetch);
  const skills = new SkillLifecycleService(skillRegistry, capabilities, executor, workers, join(skillRoot, "installed"), audit, skillAcquisition);
  const skillDiscovery = new GitHubSkillDiscovery(process.env.GITHUB_TOKEN, options.skillFetcher ?? fetch, skillRegistry);

  registerWorkspaceTools(executor, workers, workspaces);
  registerBrowserTools(executor, workers);

  const taskSessions = {
    startTask: (taskId: string): Promise<string> => session.startTask(taskId),
    stopTask: (taskId: string): Promise<void> => session.stopTask(taskId),
    stopAll: (): Promise<void> => session.stopAll()
  };

  return {
    session: taskSessions,
    capabilities,
    approvals,
    audit,
    executor,
    skills: { discovery: skillDiscovery, registry: skillRegistry, acquisition: skillAcquisition, lifecycle: skills },
    health: () => workers.health(),
    shutdown: async () => { await session.stopAll(); await workers.shutdown(); }
  };
}
