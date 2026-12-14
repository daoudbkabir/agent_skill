import type { TaskRecord } from "./types.js";

export class TaskNotFoundError extends Error {
  constructor(taskId: string) {
    super(`Task not found: ${taskId}`);
    this.name = "TaskNotFoundError";
  }
}

export class TaskConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskConflictError";
  }
}

export interface TaskRepository {
  create(task: TaskRecord): Promise<TaskRecord>;
  get(taskId: string): Promise<TaskRecord | null>;
  list(limit?: number): Promise<TaskRecord[]>;
  update(taskId: string, mutate: (current: TaskRecord) => TaskRecord): Promise<TaskRecord>;
}

function cloneTask(task: TaskRecord): TaskRecord {
  return {
    ...task,
    agents: task.agents.map((agent) => ({ ...agent })),
    sharedContext: { ...task.sharedContext },
    events: task.events.map((event) => ({ ...event }))
  };
}

/**
 * Process-local adapter for development and unit tests.
 * Replace with a durable adapter before running multiple API replicas or requiring restart recovery.
 */
export class InMemoryTaskRepository implements TaskRepository {
  private readonly tasks = new Map<string, TaskRecord>();
  private writeQueue: Promise<void> = Promise.resolve();

  async create(task: TaskRecord): Promise<TaskRecord> {
    return this.withWriteLock(() => {
      if (this.tasks.has(task.id)) throw new TaskConflictError(`Task already exists: ${task.id}`);
      this.tasks.set(task.id, cloneTask(task));
      return cloneTask(task);
    });
  }

  async get(taskId: string): Promise<TaskRecord | null> {
    const task = this.tasks.get(taskId);
    return task ? cloneTask(task) : null;
  }

  async list(limit = 50): Promise<TaskRecord[]> {
    return [...this.tasks.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(1, Math.min(limit, 100)))
      .map(cloneTask);
  }

  async update(taskId: string, mutate: (current: TaskRecord) => TaskRecord): Promise<TaskRecord> {
    return this.withWriteLock(() => {
      const current = this.tasks.get(taskId);
      if (!current) throw new TaskNotFoundError(taskId);
      const next = mutate(cloneTask(current));
      if (next.id !== current.id) throw new TaskConflictError("Task identity cannot be changed.");
      next.version = current.version + 1;
      next.updatedAt = new Date().toISOString();
      this.tasks.set(taskId, cloneTask(next));
      return cloneTask(next);
    });
  }

  private async withWriteLock<T>(operation: () => T): Promise<T> {
    const previous = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return operation();
    } finally {
      release();
    }
  }
}
