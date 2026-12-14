import type { SecureToolExecutor } from "../security/index.js";
import { WorkerManager } from "../workers/manager.js";

export const BROWSER_TOOL_IDS = {
  navigate: "browser.navigate",
  inspect: "browser.inspect",
  screenshot: "browser.screenshot",
  form: "browser.form",
  download: "browser.download"
} as const;

export interface BrowserWorkerOptions { taskId: string; workspace?: string; signal?: AbortSignal; }

export class BrowserWorker {
  constructor(private readonly manager: WorkerManager, private readonly options: BrowserWorkerOptions) {}
  navigate(url: string): Promise<unknown> { return this.run("browser.navigate", { url }); }
  inspect(): Promise<unknown> { return this.run("browser.inspect", {}); }
  screenshot(): Promise<unknown> { return this.run("browser.screenshot", {}); }
  fillForm(fields: Record<string, string>): Promise<unknown> { return this.run("browser.form", { fields }); }
  download(url: string): Promise<unknown> { return this.run("browser.download", { url }); }
  async close(): Promise<void> { await this.manager.terminateTask(this.options.taskId); }
  private run(operation: "browser.navigate" | "browser.inspect" | "browser.screenshot" | "browser.form" | "browser.download", input: Record<string, unknown>): Promise<unknown> {
    return this.manager.run({ taskId: this.options.taskId, operation, input, ...(this.options.signal ? { signal: this.options.signal } : {}) });
  }
}

function browserOptions(taskId: string, signal: AbortSignal | undefined): BrowserWorkerOptions {
  return signal ? { taskId, signal } : { taskId };
}

export function registerBrowserTools(executor: SecureToolExecutor, manager: WorkerManager): void {
  executor.registerTool(BROWSER_TOOL_IDS.navigate, async (args, context) => new BrowserWorker(manager, browserOptions(context.taskId, context.signal)).navigate(String(args.url ?? "")));
  executor.registerTool(BROWSER_TOOL_IDS.inspect, async (_args, context) => new BrowserWorker(manager, browserOptions(context.taskId, context.signal)).inspect());
  executor.registerTool(BROWSER_TOOL_IDS.screenshot, async (_args, context) => new BrowserWorker(manager, browserOptions(context.taskId, context.signal)).screenshot());
  executor.registerTool(BROWSER_TOOL_IDS.form, async (args, context) => new BrowserWorker(manager, browserOptions(context.taskId, context.signal)).fillForm((args.fields ?? {}) as Record<string, string>), "browser.submit");
  executor.registerTool(BROWSER_TOOL_IDS.download, async (args, context) => new BrowserWorker(manager, browserOptions(context.taskId, context.signal)).download(String(args.url ?? "")));
}
