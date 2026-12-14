import type { SecureToolExecutor } from "../security/index.js";
import { WorkerManager } from "../workers/manager.js";

export function registerWorkspaceTools(executor: SecureToolExecutor, manager: WorkerManager): void {
  executor.registerTool("filesystem.read", async (args, context) => manager.run({ taskId: context.taskId, operation: "filesystem.read", input: { path: String(args.path ?? "") }, ...(context.signal ? { signal: context.signal } : {}) }));
  executor.registerTool("filesystem.write", async (args, context) => manager.run({ taskId: context.taskId, operation: "filesystem.write", input: { path: String(args.path ?? ""), content: String(args.content ?? "") }, ...(context.signal ? { signal: context.signal } : {}) }));
  executor.registerTool("filesystem.list", async (args, context) => manager.run({ taskId: context.taskId, operation: "filesystem.list", input: { path: String(args.path ?? ".") }, ...(context.signal ? { signal: context.signal } : {}) }));
}
