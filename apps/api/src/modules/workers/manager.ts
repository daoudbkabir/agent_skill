import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WorkerRequestSchema, encodeFrame, parseFrames, type WorkerOperation, type WorkerResponse } from "./protocol.js";

export class WorkerError extends Error {
  constructor(message: string, readonly code: "WORKER_TIMEOUT" | "WORKER_CANCELLED" | "WORKER_CRASHED" | "WORKER_LIMIT" | "WORKER_PROTOCOL") {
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
  workerScript?: string;
}

interface Pending { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; }
interface ManagedWorker { taskId: string; process: ChildProcess; pending: Map<string, Pending>; buffer: string; closed: boolean; }

export class WorkerManager {
  private readonly maxWorkers: number;
  private readonly timeoutMs: number;
  private readonly maxOldSpaceMb: number;
  private readonly maxFileBytes: number;
  private readonly maxFrameBytes: number;
  private readonly workerScript: string;
  private readonly workers = new Map<string, ManagedWorker>();
  private readonly assignments = new Map<string, string>();
  private readonly workspaces = new Map<string, string>();

  constructor(private readonly options: WorkerManagerOptions = {}) {
    this.maxWorkers = options.maxWorkers ?? 4;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.maxOldSpaceMb = options.maxOldSpaceMb ?? 128;
    this.maxFileBytes = options.maxFileBytes ?? 5 * 1024 * 1024;
    this.maxFrameBytes = options.maxFrameBytes ?? 1 * 1024 * 1024;
    this.workerScript = options.workerScript ?? join(dirname(fileURLToPath(import.meta.url)), "worker-child.cjs");
    if (this.maxWorkers < 1 || this.timeoutMs < 1 || this.maxOldSpaceMb < 16) throw new Error("Invalid worker manager limits.");
  }

  async run(input: { taskId: string; operation: WorkerOperation; input?: Record<string, unknown>; signal?: AbortSignal }): Promise<unknown> {
    let workerId = this.assignments.get(input.taskId);
    if (!workerId) {
      if (this.workers.size >= this.maxWorkers) throw new WorkerError("Worker capacity is exhausted.", "WORKER_LIMIT");
      workerId = randomUUID();
      const worker = this.spawn(workerId, input.taskId, this.workspaces.get(input.taskId));
      this.workers.set(workerId, worker);
      this.assignments.set(input.taskId, workerId);
    }
    const worker = this.workers.get(workerId);
    if (!worker || worker.closed) throw new WorkerError("Assigned worker is unavailable.", "WORKER_CRASHED");
    const id = randomUUID();
    const parsed = WorkerRequestSchema.parse({ type: "execute", id, taskId: input.taskId, operation: input.operation, input: input.input ?? {} });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.terminateWorker(workerId!, new WorkerError("Worker execution timed out.", "WORKER_TIMEOUT"));
      }, this.timeoutMs);
      worker.pending.set(id, { resolve, reject, timer });
      const onAbort = () => {
        if (!worker.pending.has(id)) return;
        this.terminateWorker(workerId!, new WorkerError("Worker execution was cancelled.", "WORKER_CANCELLED"));
      };
      if (input.signal?.aborted) return onAbort();
      input.signal?.addEventListener("abort", onAbort, { once: true });
      worker.process.stdin?.write(encodeFrame(parsed));
    });
  }

  assignWorkspace(taskId: string, workspace: string): void {
    if (!taskId.trim() || !workspace.trim()) throw new Error("Task and workspace are required.");
    if (this.assignments.has(taskId)) throw new Error("Cannot change a workspace while its worker is active.");
    this.workspaces.set(taskId, workspace);
  }

  unassignWorkspace(taskId: string): void {
    this.workspaces.delete(taskId);
  }

  async terminateTask(taskId: string): Promise<void> {
    const workerId = this.assignments.get(taskId);
    if (workerId) this.terminateWorker(workerId, new WorkerError("Task worker terminated.", "WORKER_CANCELLED"));
  }

  async shutdown(): Promise<void> {
    for (const workerId of [...this.workers.keys()]) this.terminateWorker(workerId, new WorkerError("Worker manager shut down.", "WORKER_CANCELLED"));
  }

  health(): { activeWorkers: number; assignments: number; maxWorkers: number } {
    return { activeWorkers: this.workers.size, assignments: this.assignments.size, maxWorkers: this.maxWorkers };
  }

  private spawn(workerId: string, taskId: string, workspace?: string): ManagedWorker {
    const child = fork(this.workerScript, [], {
      cwd: process.cwd(),
      silent: true,
      execArgv: [`--max-old-space-size=${this.maxOldSpaceMb}`],
      env: { AGENT_WORKSPACE: workspace ?? process.env.AGENT_WORKSPACE ?? process.cwd(), AGENT_MAX_FILE_BYTES: String(this.maxFileBytes), PATH: process.env.PATH ?? "" }
    });
    const managed: ManagedWorker = { taskId, process: child, pending: new Map(), buffer: "", closed: false };
    child.stdout?.on("data", (chunk: Buffer) => {
      try {
        const nextBuffer = managed.buffer + chunk.toString("utf8");
        if (Buffer.byteLength(nextBuffer) > this.maxFrameBytes) throw new Error("Worker protocol frame exceeds the configured limit.");
        const parsed = parseFrames(nextBuffer);
        managed.buffer = parsed.remainder;
        for (const response of parsed.messages) this.handleResponse(managed, response);
      } catch (error) {
        this.terminateWorker(workerId, new WorkerError(error instanceof Error ? error.message : "Invalid worker protocol.", "WORKER_PROTOCOL"));
      }
    });
    child.on("error", (error) => this.terminateWorker(workerId, new WorkerError(error.message, "WORKER_CRASHED")));
    child.on("exit", (code, signal) => {
      if (!managed.closed) this.terminateWorker(workerId, new WorkerError(`Worker exited (${code ?? "signal " + signal}).`, "WORKER_CRASHED"));
    });
    return managed;
  }

  private handleResponse(worker: ManagedWorker, response: WorkerResponse): void {
    if (response.type === "ready") return;
    const pending = worker.pending.get(response.id);
    if (!pending) return;
    worker.pending.delete(response.id);
    clearTimeout(pending.timer);
    if (response.type === "error") pending.reject(new WorkerError(response.message, response.code === "WORKER_OPERATION_FAILED" ? "WORKER_PROTOCOL" : "WORKER_CRASHED"));
    else pending.resolve(response.output);
  }

  private terminateWorker(workerId: string, error: WorkerError): void {
    const worker = this.workers.get(workerId);
    if (!worker || worker.closed) return;
    worker.closed = true;
    for (const pending of worker.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    worker.pending.clear();
    this.workers.delete(workerId);
    if (this.assignments.get(worker.taskId) === workerId) this.assignments.delete(worker.taskId);
    this.workspaces.delete(worker.taskId);
    worker.process.kill("SIGKILL");
  }
}
