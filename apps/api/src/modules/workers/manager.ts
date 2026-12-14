import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkerRequestSchema, encodeFrame, parseFrames, type WorkerOperation, type WorkerResponse } from "./protocol.js";

const FILESYSTEM_OPERATIONS = new Set<WorkerOperation>(["filesystem.read", "filesystem.write", "filesystem.list"]);

export class WorkerError extends Error {
  constructor(message: string, readonly code: "WORKER_TIMEOUT" | "WORKER_CANCELLED" | "WORKER_CRASHED" | "WORKER_LIMIT" | "WORKER_PROTOCOL" | "WORKER_IO" | "WORKSPACE_NOT_ASSIGNED" | "WORKER_NOT_READY") {
    super(message);
    this.name = "WorkerError";
  }
}

export interface WorkerManagerOptions {
  maxWorkers?: number;
  timeoutMs?: number;
  maxOldSpaceMb?: number;
  maxFileBytes?: number;
  maxFrameBytes?: number;
  workspaceRoot?: string;
  workerScript?: string;
}

interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; onAbort: (() => void) | undefined; removeAbort: (() => void) | undefined; }
interface ManagedWorker { taskId: string; process: ChildProcess; pending: Map<string, Pending>; buffer: string; closed: boolean; ready: Promise<void>; resolveReady: () => void; rejectReady: (error: Error) => void; }

export class WorkerManager {
  private readonly maxWorkers: number;
  private readonly timeoutMs: number;
  private readonly maxOldSpaceMb: number;
  private readonly maxFileBytes: number;
  private readonly maxFrameBytes: number;
  private readonly workspaceRoot: string | undefined;
  private readonly workerScript: string;
  private readonly workers = new Map<string, ManagedWorker>();
  private readonly assignments = new Map<string, string>();
  private readonly workspaces = new Map<string, string>();
  private readonly workspaceOwners = new Map<string, string>();

  constructor(options: WorkerManagerOptions = {}) {
    this.maxWorkers = options.maxWorkers ?? 4;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxOldSpaceMb = options.maxOldSpaceMb ?? 128;
    this.maxFileBytes = options.maxFileBytes ?? 5 * 1024 * 1024;
    this.maxFrameBytes = options.maxFrameBytes ?? 1 * 1024 * 1024;
    this.workspaceRoot = options.workspaceRoot ? resolve(options.workspaceRoot) : undefined;
    this.workerScript = options.workerScript ?? join(dirname(fileURLToPath(import.meta.url)), "worker-child.cjs");
    if (this.maxWorkers < 1 || this.timeoutMs < 1 || this.maxOldSpaceMb < 16 || !Number.isSafeInteger(this.maxFileBytes) || this.maxFileBytes < 1 || !Number.isSafeInteger(this.maxFrameBytes) || this.maxFrameBytes < 256) {
      throw new Error("Invalid worker manager limits.");
    }
  }

  async run(input: { taskId: string; operation: WorkerOperation; input?: Record<string, unknown>; signal?: AbortSignal }): Promise<unknown> {
    const workspace = this.workspaces.get(input.taskId);
    if (FILESYSTEM_OPERATIONS.has(input.operation) && !workspace) throw new WorkerError("Filesystem operations require a server-assigned task workspace.", "WORKSPACE_NOT_ASSIGNED");
    let workerId = this.assignments.get(input.taskId);
    if (!workerId) {
      if (this.workers.size >= this.maxWorkers) throw new WorkerError("Worker capacity is exhausted.", "WORKER_LIMIT");
      workerId = randomUUID();
      const worker = this.spawn(workerId, input.taskId, workspace);
      this.workers.set(workerId, worker);
      this.assignments.set(input.taskId, workerId);
    }
    const worker = this.workers.get(workerId);
    if (!worker || worker.closed) throw new WorkerError("Assigned worker is unavailable.", "WORKER_CRASHED");
    await worker.ready.catch(() => { throw new WorkerError("Worker did not become ready.", "WORKER_NOT_READY"); });
    if (input.signal?.aborted) throw new WorkerError("Worker execution was cancelled.", "WORKER_CANCELLED");
    const id = randomUUID();
    const parsed = WorkerRequestSchema.parse({ type: "execute", id, taskId: input.taskId, operation: input.operation, input: input.input ?? {} });
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => this.terminateWorker(workerId!, new WorkerError("Worker execution timed out.", "WORKER_TIMEOUT")), this.timeoutMs);
      const pending: Pending = { resolve: resolvePromise, reject: rejectPromise, timer, onAbort: undefined, removeAbort: undefined };
      const onAbort = () => {
        if (!worker.pending.has(id)) return;
        this.terminateWorker(workerId!, new WorkerError("Worker execution was cancelled.", "WORKER_CANCELLED"));
      };
      pending.onAbort = onAbort;
      worker.pending.set(id, pending);
      if (input.signal) {
        input.signal.addEventListener("abort", onAbort, { once: true });
        pending.removeAbort = () => input.signal?.removeEventListener("abort", onAbort);
      }
      try {
        const accepted = worker.process.stdin?.write(encodeFrame(parsed));
        if (accepted === false) throw new Error("Worker stdin backpressure rejected the request.");
      } catch (error) {
        this.terminateWorker(workerId!, new WorkerError(error instanceof Error ? error.message : "Worker stdin failed.", "WORKER_IO"));
      }
    });
  }

  assignWorkspace(taskId: string, workspace: string): void {
    if (!taskId.trim() || !isAbsolute(workspace) || workspace.includes("\0") || workspace.includes(`${sep}..${sep}`)) throw new WorkerError("Workspace assignment is invalid.", "WORKSPACE_NOT_ASSIGNED");
    const safe = resolve(workspace);
    if (this.workspaceRoot && !(safe === this.workspaceRoot || safe.startsWith(`${this.workspaceRoot}${sep}`))) throw new WorkerError("Workspace is outside the configured workspace root.", "WORKSPACE_NOT_ASSIGNED");
    if (this.workspaceOwners.get(safe) !== taskId) throw new WorkerError("Workspace is not owned by this task.", "WORKSPACE_NOT_ASSIGNED");
    if (this.assignments.has(taskId)) throw new WorkerError("Cannot change a workspace while its worker is active.", "WORKSPACE_NOT_ASSIGNED");
    this.workspaces.set(taskId, safe);
  }

  registerServerWorkspace(taskId: string, workspace: string): void {
    if (!taskId.trim() || !isAbsolute(workspace)) throw new WorkerError("Workspace registration is invalid.", "WORKSPACE_NOT_ASSIGNED");
    const safe = resolve(workspace);
    if (this.workspaceRoot && !(safe === this.workspaceRoot || safe.startsWith(`${this.workspaceRoot}${sep}`))) throw new WorkerError("Workspace is outside the configured workspace root.", "WORKSPACE_NOT_ASSIGNED");
    const currentOwner = this.workspaceOwners.get(safe);
    if (currentOwner && currentOwner !== taskId) throw new WorkerError("Workspace is already owned by another task.", "WORKSPACE_NOT_ASSIGNED");
    this.workspaceOwners.set(safe, taskId);
  }

  unassignWorkspace(taskId: string): void { this.workspaces.delete(taskId); }

  async terminateTask(taskId: string): Promise<void> {
    const workerId = this.assignments.get(taskId);
    if (workerId) this.terminateWorker(workerId, new WorkerError("Task worker terminated.", "WORKER_CANCELLED"));
    this.workspaces.delete(taskId);
    for (const [workspace, owner] of this.workspaceOwners) if (owner === taskId) this.workspaceOwners.delete(workspace);
  }

  async shutdown(): Promise<void> {
    for (const workerId of [...this.workers.keys()]) this.terminateWorker(workerId, new WorkerError("Worker manager shut down.", "WORKER_CANCELLED"));
    this.workspaces.clear();
    this.workspaceOwners.clear();
  }

  health(): { activeWorkers: number; assignments: number; maxWorkers: number } { return { activeWorkers: this.workers.size, assignments: this.assignments.size, maxWorkers: this.maxWorkers }; }

  private spawn(workerId: string, taskId: string, workspace?: string): ManagedWorker {
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolvePromise, rejectPromise) => { resolveReady = resolvePromise; rejectReady = rejectPromise; });
    ready.catch(() => undefined);
    const child = fork(this.workerScript, [], {
      cwd: "/",
      silent: true,
      execArgv: [`--max-old-space-size=${this.maxOldSpaceMb}`],
      env: { AGENT_WORKSPACE: workspace ?? "", AGENT_MAX_FILE_BYTES: String(this.maxFileBytes), PATH: process.env.PATH ?? "" }
    });
    const managed: ManagedWorker = { taskId, process: child, pending: new Map(), buffer: "", closed: false, ready, resolveReady, rejectReady };
    child.stdout?.on("data", (chunk: Buffer) => {
      try {
        const nextBuffer = managed.buffer + chunk.toString("utf8");
        if (Buffer.byteLength(nextBuffer) > this.maxFrameBytes) throw new Error("Worker protocol frame exceeds the configured limit.");
        const parsed = parseFrames(nextBuffer);
        managed.buffer = parsed.remainder;
        for (const response of parsed.messages) this.handleResponse(managed, response);
      } catch (error) { this.terminateWorker(workerId, new WorkerError(error instanceof Error ? error.message : "Invalid worker protocol.", "WORKER_PROTOCOL")); }
    });
    child.stdin?.on("error", (error) => this.terminateWorker(workerId, new WorkerError(error.message, "WORKER_IO")));
    child.on("error", (error) => this.terminateWorker(workerId, new WorkerError(error.message, "WORKER_CRASHED")));
    child.on("exit", (code, signal) => { if (!managed.closed) this.terminateWorker(workerId, new WorkerError(`Worker exited (${code ?? "signal " + signal}).`, "WORKER_CRASHED")); });
    return managed;
  }

  private handleResponse(worker: ManagedWorker, response: WorkerResponse): void {
    if (response.type === "ready") { worker.resolveReady(); return; }
    const pending = worker.pending.get(response.id);
    if (!pending) return;
    worker.pending.delete(response.id);
    clearTimeout(pending.timer);
    pending.removeAbort?.();
    pending.onAbort = undefined;
    if (response.type === "error") pending.reject(new WorkerError(response.message, "WORKER_PROTOCOL"));
    else pending.resolve(response.output);
  }

  private terminateWorker(workerId: string, error: WorkerError): void {
    const worker = this.workers.get(workerId);
    if (!worker || worker.closed) return;
    worker.closed = true;
    worker.rejectReady(error);
    for (const pending of worker.pending.values()) { clearTimeout(pending.timer); pending.removeAbort?.(); pending.onAbort = undefined; pending.reject(error); }
    worker.pending.clear();
    this.workers.delete(workerId);
    if (this.assignments.get(worker.taskId) === workerId) this.assignments.delete(worker.taskId);
    this.workspaces.delete(worker.taskId);
    for (const [workspace, owner] of this.workspaceOwners) if (owner === worker.taskId) this.workspaceOwners.delete(workspace);
    worker.process.kill("SIGKILL");
  }
}
