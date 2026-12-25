import { appendFile, mkdir, open, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { TaskRecordSchema, type TaskRecord } from "./types.js";
import { TaskConflictError, TaskNotFoundError, type TaskRepository } from "./repository.js";

const now = (): string => new Date().toISOString();

/**
 * Durable, single-process task repository backed by an append-only JSONL journal.
 * Every mutation is fsynced before it is acknowledged. The latest valid snapshot
 * for each task is reconstructed on startup.
 *
 * This is intentionally dependency-free for low-memory Windows/Linux installs.
 * It is not a multi-process database; run one API process against a data directory.
 */
export class JsonlTaskRepository implements TaskRepository {
  private readonly tasks = new Map<string, TaskRecord>();
  private writeQueue: Promise<void> = Promise.resolve();

  private constructor(private readonly filePath: string) {}

  static async open(filePath: string): Promise<JsonlTaskRepository> {
    const repository = new JsonlTaskRepository(resolve(filePath));
    await repository.load();
    return repository;
  }

  async create(task: TaskRecord): Promise<TaskRecord> {
    return this.withWriteLock(async () => {
      if (this.tasks.has(task.id)) throw new TaskConflictError(`Task already exists: ${task.id}`);
      const safe = TaskRecordSchema.parse(task);
      await this.persist(safe);
      this.tasks.set(safe.id, safe);
      return this.clone(safe);
    });
  }

  async get(taskId: string): Promise<TaskRecord | null> {
    const task = this.tasks.get(taskId);
    return task ? this.clone(task) : null;
  }

  async list(limit = 50): Promise<TaskRecord[]> {
    return [...this.tasks.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(1, Math.min(limit, 100)))
      .map((task) => this.clone(task));
  }

  async update(taskId: string, mutate: (current: TaskRecord) => TaskRecord): Promise<TaskRecord> {
    return this.withWriteLock(async () => {
      const current = this.tasks.get(taskId);
      if (!current) throw new TaskNotFoundError(taskId);
      const next = TaskRecordSchema.parse(mutate(this.clone(current)));
      if (next.id !== current.id) throw new TaskConflictError("Task identity cannot be changed.");
      next.version = current.version + 1;
      next.updatedAt = now();
      await this.persist(next);
      this.tasks.set(taskId, this.clone(next));
      return this.clone(next);
    });
  }

  private async load(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }

    const lines = raw.split("\n");
    const hasTrailingNewline = raw.endsWith("\n");
    if (!hasTrailingNewline) lines.pop(); // Ignore a torn final append after power loss.
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new Error(`Task journal is corrupt at line ${index + 1}; refusing unsafe recovery.`);
      }
      const task = TaskRecordSchema.parse(parsed);
      const previous = this.tasks.get(task.id);
      if (!previous || task.version >= previous.version) this.tasks.set(task.id, task);
    }

    // Requeue only work that was actively running when the process stopped.
    // Completed agent outputs remain durable and are skipped by the orchestrator.
    for (const [taskId, task] of this.tasks) {
      const interruptedAgents = task.agents.some((agent) => agent.status === "running");
      if (task.status !== "running" && !interruptedAgents) continue;
      const recovered: TaskRecord = {
        ...task,
        status: task.status === "running" ? "queued" : task.status,
        agents: task.agents.map((agent) => agent.status === "running"
          ? { ...agent, status: "pending", startedAt: null }
          : agent),
        events: [...task.events, {
          id: randomUUID(),
          type: "task.recovered",
          at: now(),
          message: "Interrupted execution recovered from durable storage."
        }],
        version: task.version + 1,
        updatedAt: now()
      };
      await this.persist(recovered);
      this.tasks.set(taskId, recovered);
    }
  }

  private async persist(task: TaskRecord): Promise<void> {
    const handle = await open(this.filePath, "a", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(task)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  private clone(task: TaskRecord): TaskRecord {
    return {
      ...task,
      agents: task.agents.map((agent) => ({ ...agent })),
      sharedContext: { ...task.sharedContext },
      events: task.events.map((event) => ({ ...event }))
    };
  }

  private async withWriteLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolveQueue) => { release = resolveQueue; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}
