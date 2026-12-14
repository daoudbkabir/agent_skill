import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkerRequestSchema, encodeFrame, parseFrames, type WorkerOperation, type WorkerResponse } from "./protocol.js";

const FILESYSTEM_OPERATIONS = new Set<WorkerOperation>(["filesystem.read", "filesystem.write", "filesystem.list", "browser.download"]);

export class WorkerError extends Error {
  constructor(message: string, readonly code: "WORKER_TIMEOUT" | "WORKER_CANCELLED" | "WORKER_LIMIT" | "WORKER_CRASHED" | "WORKER_PROTOCOL" | "WORKER_IO" | "WORKER_NOT_READY" | "WORKSPACE_NOT_ASSIGNED") { super(message); this.name = "WorkerError"; }
}
export interface WorkerManagerOptions { maxWorkers?: number; timeoutMs?: number; maxOldSpaceMb?: number; maxFileBytes?: number; maxFrameBytes?: number; workspaceRoot?: string; workerScript?: string; }
interface Pending { resolve: (value: unknown) => void; reject: (value: Error) => void; timer: NodeJS.Timeout; removeAbort: (() => void) | undefined; }
interface ManagedWorker { taskId: string; process: ChildProcess; pending: Map<string, Pending>; buffer: string; closed: boolean; ready: Promise<void>; resolveReady: () => void; rejectReady: (error: Error) => void; exited: Promise<void>; resolveExited: () => void; }

export class WorkerManager {
  private readonly maxWorkers: number; private readonly timeoutMs: number; private readonly maxOldSpaceMb: number; private readonly maxFileBytes: number; private readonly maxFrameBytes: number; private readonly workspaceRoot: string | undefined; private readonly workerScript: string;
  private readonly workers = new Map<string, ManagedWorker>(); private readonly assignments = new Map<string, string>(); private readonly workspaces = new Map<string, string>(); private readonly workspaceOwners = new Map<string, string>(); private readonly queues = new Map<string, Promise<void>>(); private readonly generations = new Map<string, number>();

  constructor(options: WorkerManagerOptions = {}) {
    this.maxWorkers = options.maxWorkers ?? 4; this.timeoutMs = options.timeoutMs ?? 30_000; this.maxOldSpaceMb = options.maxOldSpaceMb ?? 128; this.maxFileBytes = options.maxFileBytes ?? 5 * 1024 * 1024; this.maxFrameBytes = options.maxFrameBytes ?? 1 * 1024 * 1024; this.workspaceRoot = options.workspaceRoot ? resolve(options.workspaceRoot) : undefined; this.workerScript = options.workerScript ?? join(dirname(fileURLToPath(import.meta.url)), "worker-child.cjs");
    if (this.maxWorkers < 1 || this.timeoutMs < 1 || this.maxOldSpaceMb < 16 || !Number.isSafeInteger(this.maxFileBytes) || this.maxFileBytes < 1 || !Number.isSafeInteger(this.maxFrameBytes) || this.maxFrameBytes < 256) throw new Error("Invalid worker manager limits.");
  }

  run(input: { taskId: string; operation: WorkerOperation; input?: Record<string, unknown>; signal?: AbortSignal }): Promise<unknown> {
    const generation = this.generations.get(input.taskId) ?? 0;
    const previous = this.queues.get(input.taskId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => {
      if ((this.generations.get(input.taskId) ?? 0) !== generation) throw new WorkerError("Queued worker operation was cancelled.", "WORKER_CANCELLED");
      if (input.signal?.aborted) throw new WorkerError("Worker execution was cancelled.", "WORKER_CANCELLED");
      return this.runOnce(input);
    });
    const settled = current.then(() => undefined, () => undefined);
    this.queues.set(input.taskId, settled);
    void settled.then(() => { if (this.queues.get(input.taskId) === settled) this.queues.delete(input.taskId); });
    if (!input.signal) return current;
    let removeAbort: (() => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      const onAbort = () => reject(new WorkerError("Queued worker operation was cancelled.", "WORKER_CANCELLED"));
      if (input.signal?.aborted) onAbort();
      else { input.signal?.addEventListener("abort", onAbort, { once: true }); removeAbort = () => input.signal?.removeEventListener("abort", onAbort); }
    });
    return Promise.race([current, cancelled]).finally(() => removeAbort?.());
  }

  private async runOnce(input: { taskId: string; operation: WorkerOperation; input?: Record<string, unknown>; signal?: AbortSignal }): Promise<unknown> {
    const workspace = this.workspaces.get(input.taskId);
    if (FILESYSTEM_OPERATIONS.has(input.operation) && !workspace) throw new WorkerError("Filesystem operations require a server-assigned task workspace.", "WORKSPACE_NOT_ASSIGNED");
    let workerId = this.assignments.get(input.taskId);
    if (!workerId) {
      if (this.workers.size >= this.maxWorkers) throw new WorkerError("Worker capacity is exhausted.", "WORKER_LIMIT");
      workerId = randomUUID(); const worker = this.spawn(workerId, input.taskId, workspace); this.workers.set(workerId, worker); this.assignments.set(input.taskId, workerId);
    }
    const worker = this.workers.get(workerId); if (!worker || worker.closed) throw new WorkerError("Assigned worker is unavailable.", "WORKER_CRASHED");
    await worker.ready.catch((error: unknown) => {
      if (error instanceof WorkerError && error.code === "WORKER_CANCELLED") throw error;
      throw new WorkerError("Worker did not become ready.", "WORKER_NOT_READY");
    });
    if (input.signal?.aborted) throw new WorkerError("Worker execution was cancelled.", "WORKER_CANCELLED");
    const id = randomUUID(); const parsed = WorkerRequestSchema.parse({ type: "execute", id, taskId: input.taskId, operation: input.operation, input: input.input ?? {} });
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => { void this.terminateWorker(workerId!, new WorkerError("Worker execution timed out.", "WORKER_TIMEOUT")); }, this.timeoutMs);
      const pending: Pending = { resolve: resolvePromise, reject: rejectPromise, timer, removeAbort: undefined }; worker.pending.set(id, pending);
      const onAbort = () => { if (worker.pending.has(id)) void this.terminateWorker(workerId!, new WorkerError("Worker execution was cancelled.", "WORKER_CANCELLED")); };
      if (input.signal) { input.signal.addEventListener("abort", onAbort, { once: true }); pending.removeAbort = () => input.signal?.removeEventListener("abort", onAbort); }
      try { if (worker.process.stdin?.write(encodeFrame(parsed)) === false) throw new Error("Worker stdin backpressure rejected the request."); }
      catch (error) { void this.terminateWorker(workerId!, new WorkerError(error instanceof Error ? error.message : "Worker stdin failed.", "WORKER_IO")); }
    });
  }

  registerServerWorkspace(taskId: string, workspace: string): void { if (!taskId.trim() || !isAbsolute(workspace)) throw new WorkerError("Workspace registration is invalid.", "WORKSPACE_NOT_ASSIGNED"); const safe = resolve(workspace); if (this.workspaceRoot && !(safe === this.workspaceRoot || safe.startsWith(`${this.workspaceRoot}${sep}`))) throw new WorkerError("Workspace is outside the configured workspace root.", "WORKSPACE_NOT_ASSIGNED"); const owner = this.workspaceOwners.get(safe); if (owner && owner !== taskId) throw new WorkerError("Workspace is already owned by another task.", "WORKSPACE_NOT_ASSIGNED"); this.workspaceOwners.set(safe, taskId); }
  assignWorkspace(taskId: string, workspace: string): void { if (!taskId.trim() || !isAbsolute(workspace) || workspace.includes("\0") || workspace.includes(`${sep}..${sep}`)) throw new WorkerError("Workspace assignment is invalid.", "WORKSPACE_NOT_ASSIGNED"); const safe = resolve(workspace); if (this.workspaceRoot && !(safe === this.workspaceRoot || safe.startsWith(`${this.workspaceRoot}${sep}`))) throw new WorkerError("Workspace is outside the configured workspace root.", "WORKSPACE_NOT_ASSIGNED"); if (this.workspaceOwners.get(safe) !== taskId) throw new WorkerError("Workspace is not owned by this task.", "WORKSPACE_NOT_ASSIGNED"); if (this.assignments.has(taskId)) throw new WorkerError("Cannot change a workspace while its worker is active.", "WORKSPACE_NOT_ASSIGNED"); this.workspaces.set(taskId, safe); }
  unassignWorkspace(taskId: string): void { this.workspaces.delete(taskId); }

  async terminateTask(taskId: string): Promise<void> { this.generations.set(taskId, (this.generations.get(taskId) ?? 0) + 1); const workerId = this.assignments.get(taskId); if (workerId) await this.terminateWorker(workerId, new WorkerError("Task worker terminated.", "WORKER_CANCELLED")); this.workspaces.delete(taskId); for (const [workspace, owner] of this.workspaceOwners) if (owner === taskId) this.workspaceOwners.delete(workspace); }
  async shutdown(): Promise<void> { for (const workerId of [...this.workers.keys()]) await this.terminateWorker(workerId, new WorkerError("Worker manager shut down.", "WORKER_CANCELLED")); this.queues.clear(); this.workspaces.clear(); this.workspaceOwners.clear(); }
  health(): { activeWorkers: number; assignments: number; maxWorkers: number } { return { activeWorkers: this.workers.size, assignments: this.assignments.size, maxWorkers: this.maxWorkers }; }
  hasTaskWorker(taskId: string): boolean { return this.assignments.has(taskId); }
  hasAssignedWorkspace(taskId: string): boolean { return this.workspaces.has(taskId); }

  private spawn(workerId: string, taskId: string, workspace?: string): ManagedWorker {
    let resolveReady!: () => void; let rejectReady!: (error: Error) => void; let resolveExited!: () => void;
    const ready = new Promise<void>((resolvePromise, rejectPromise) => { resolveReady = resolvePromise; rejectReady = rejectPromise; }); ready.catch(() => undefined);
    const exited = new Promise<void>((resolvePromise) => { resolveExited = resolvePromise; }); exited.catch(() => undefined);
    const child = fork(this.workerScript, [], { cwd: "/", silent: true, execArgv: [`--max-old-space-size=${this.maxOldSpaceMb}`], env: { AGENT_WORKSPACE: workspace ?? "", AGENT_MAX_FILE_BYTES: String(this.maxFileBytes), CHROMIUM_PATH: process.env.CHROMIUM_PATH ?? "", HOME: process.env.HOME ?? "/tmp", TMPDIR: process.env.TMPDIR ?? "/tmp", PATH: process.env.PATH ?? "" } });
    const managed: ManagedWorker = { taskId, process: child, pending: new Map(), buffer: "", closed: false, ready, resolveReady, rejectReady, exited, resolveExited };
    child.stdout?.on("data", (chunk: Buffer) => { try { const nextBuffer = managed.buffer + chunk.toString("utf8"); if (Buffer.byteLength(nextBuffer) > this.maxFrameBytes) throw new Error("Worker protocol frame exceeds the configured limit."); const parsed = parseFrames(nextBuffer); managed.buffer = parsed.remainder; for (const response of parsed.messages) this.handleResponse(workerId, managed, response); } catch (error) { void this.terminateWorker(workerId, new WorkerError(error instanceof Error ? error.message : "Invalid worker protocol.", "WORKER_PROTOCOL")); } });
    child.stdin?.on("error", (error) => { void this.terminateWorker(workerId, new WorkerError(error.message, "WORKER_IO")); });
    child.on("error", (error) => { void this.terminateWorker(workerId, new WorkerError(error.message, "WORKER_CRASHED")); });
    child.on("exit", (code, signal) => { managed.resolveExited(); if (!managed.closed) void this.terminateWorker(workerId, new WorkerError(`Worker exited (${code ?? "signal " + signal}).`, "WORKER_CRASHED")); });
    return managed;
  }

  private handleResponse(workerId: string, worker: ManagedWorker, response: WorkerResponse): void { if (response.type === "ready") { worker.resolveReady(); return; } const pending = worker.pending.get(response.id); if (!pending) { void this.terminateWorker(workerId, new WorkerError("Worker returned an unknown response ID.", "WORKER_PROTOCOL")); return; } worker.pending.delete(response.id); clearTimeout(pending.timer); pending.removeAbort?.(); if (response.type === "error") pending.reject(new WorkerError(response.message, "WORKER_PROTOCOL")); else pending.resolve(response.output); }

  private async terminateWorker(workerId: string, error: WorkerError): Promise<void> { const worker = this.workers.get(workerId); if (!worker) return; if (worker.closed) { await worker.exited; return; } worker.closed = true; worker.rejectReady(error); for (const pending of worker.pending.values()) { clearTimeout(pending.timer); pending.removeAbort?.(); pending.reject(error); } worker.pending.clear(); this.workers.delete(workerId); if (this.assignments.get(worker.taskId) === workerId) this.assignments.delete(worker.taskId); this.workspaces.delete(worker.taskId); for (const [workspace, owner] of this.workspaceOwners) if (owner === worker.taskId) this.workspaceOwners.delete(workspace); worker.process.kill("SIGTERM"); const forceTimer = setTimeout(() => { if (worker.process.exitCode === null && worker.process.signalCode === null) worker.process.kill("SIGKILL"); }, 1_500); forceTimer.unref(); await worker.exited; clearTimeout(forceTimer); }
}
