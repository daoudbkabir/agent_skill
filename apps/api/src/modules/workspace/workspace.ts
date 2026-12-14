import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";

export class WorkspaceSecurityError extends Error {
  constructor(message: string, readonly code: "PATH_OUTSIDE_WORKSPACE" | "FILE_TOO_LARGE" | "INVALID_PATH" | "WORKSPACE_NOT_FOUND" | "TASK_NOT_ASSIGNED") {
    super(message);
    this.name = "WorkspaceSecurityError";
  }
}

export interface WorkspaceOptions { rootDir: string; maxFileBytes?: number; maxFiles?: number; }
export interface WorkspaceEntry { name: string; type: "file" | "directory"; size: number; }

export class WorkspaceManager {
  private readonly rootDir: string;
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;
  private readonly workspaces = new Set<string>();
  private readonly taskWorkspaces = new Map<string, string>();

  constructor(options: WorkspaceOptions) {
    this.rootDir = resolve(options.rootDir);
    this.maxFileBytes = options.maxFileBytes ?? 5 * 1024 * 1024;
    this.maxFiles = options.maxFiles ?? 1_000;
    if (!Number.isSafeInteger(this.maxFileBytes) || this.maxFileBytes < 1) throw new Error("maxFileBytes must be positive.");
    if (!Number.isSafeInteger(this.maxFiles) || this.maxFiles < 1) throw new Error("maxFiles must be positive.");
  }

  async create(taskId: string): Promise<string> {
    this.validateTaskId(taskId);
    if (this.taskWorkspaces.has(taskId)) throw new WorkspaceSecurityError("Task already has a workspace.", "TASK_NOT_ASSIGNED");
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    const workspace = resolve(await mkdtemp(resolve(this.rootDir, `${taskId}-`)));
    this.assertInsideRoot(workspace);
    this.workspaces.add(workspace);
    this.taskWorkspaces.set(taskId, workspace);
    return workspace;
  }

  workspaceForTask(taskId: string): string {
    const workspace = this.taskWorkspaces.get(taskId);
    if (!workspace) throw new WorkspaceSecurityError("The task has no server-assigned workspace.", "TASK_NOT_ASSIGNED");
    this.assertManaged(workspace);
    return workspace;
  }

  hasTask(taskId: string): boolean { return this.taskWorkspaces.has(taskId); }

  async cleanupTask(taskId: string): Promise<void> {
    const workspace = this.taskWorkspaces.get(taskId);
    if (!workspace) return;
    await this.cleanup(workspace);
    this.taskWorkspaces.delete(taskId);
  }

  async cleanup(workspace: string): Promise<void> {
    const safe = resolve(workspace);
    this.assertManaged(safe);
    this.assertInsideRoot(safe);
    this.workspaces.delete(safe);
    for (const [taskId, assigned] of this.taskWorkspaces) if (assigned === safe) this.taskWorkspaces.delete(taskId);
    await rm(safe, { recursive: true, force: true });
  }

  assertManaged(workspace: string): void {
    const safe = resolve(workspace);
    if (!this.workspaces.has(safe)) throw new WorkspaceSecurityError("Workspace is not managed by this instance.", "WORKSPACE_NOT_FOUND");
    this.assertInsideRoot(safe);
  }

  resolvePath(workspace: string, relativePath: string): string {
    this.assertManaged(workspace);
    if (!relativePath || relativePath.includes("\0")) throw new WorkspaceSecurityError("Invalid workspace path.", "INVALID_PATH");
    const base = resolve(workspace);
    const candidate = resolve(base, relativePath);
    if (!this.isInside(base, candidate)) throw new WorkspaceSecurityError("Path escapes the task workspace.", "PATH_OUTSIDE_WORKSPACE");
    return candidate;
  }

  async write(workspace: string, relativePath: string, content: string | Uint8Array): Promise<{ path: string; bytes: number }> {
    const path = this.resolvePath(workspace, relativePath);
    const data = Buffer.from(content);
    if (data.byteLength > this.maxFileBytes) throw new WorkspaceSecurityError("File exceeds the workspace size limit.", "FILE_TOO_LARGE");
    const parent = resolve(path, "..");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const parentReal = await realpath(parent);
    if (!this.isInside(await realpath(workspace), parentReal)) throw new WorkspaceSecurityError("Parent path escapes the task workspace.", "PATH_OUTSIDE_WORKSPACE");
    const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW || 0), 0o600);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new WorkspaceSecurityError("Only regular files may be written.", "INVALID_PATH");
      const result = await handle.write(data, 0, data.byteLength);
      if (result.bytesWritten !== data.byteLength) throw new WorkspaceSecurityError("Bounded workspace write was incomplete.", "FILE_TOO_LARGE");
    } finally {
      await handle.close();
    }
    return { path: relative(workspace, path), bytes: data.byteLength };
  }

  async read(workspace: string, relativePath: string): Promise<Buffer> {
    const path = await this.safeExistingPath(workspace, relativePath);
    const info = await stat(path);
    if (!info.isFile()) throw new WorkspaceSecurityError("Only regular files may be read.", "INVALID_PATH");
    if (info.size > this.maxFileBytes) throw new WorkspaceSecurityError("File exceeds the workspace size limit.", "FILE_TOO_LARGE");
    return readFile(path);
  }

  async list(workspace: string, relativePath = "."): Promise<WorkspaceEntry[]> {
    const path = await this.safeExistingPath(workspace, relativePath);
    const entries = await readdir(path, { withFileTypes: true });
    if (entries.length > this.maxFiles) throw new WorkspaceSecurityError("Workspace file count exceeds the limit.", "FILE_TOO_LARGE");
    return Promise.all(entries.map(async (entry) => {
      const entryPath = resolve(path, entry.name);
      const info = await stat(entryPath);
      return { name: relative(workspace, entryPath), type: entry.isDirectory() ? "directory" : "file", size: info.size } satisfies WorkspaceEntry;
    }));
  }

  private async safeExistingPath(workspace: string, relativePath: string): Promise<string> {
    const path = this.resolvePath(workspace, relativePath);
    const base = await realpath(workspace);
    const actual = await realpath(path).catch(() => { throw new WorkspaceSecurityError("Workspace path does not exist.", "INVALID_PATH"); });
    if (!this.isInside(base, actual)) throw new WorkspaceSecurityError("Symlink resolves outside the task workspace.", "PATH_OUTSIDE_WORKSPACE");
    return actual;
  }

  private assertInsideRoot(path: string): void {
    if (!this.isInside(this.rootDir, resolve(path))) throw new WorkspaceSecurityError("Workspace is outside its configured root.", "PATH_OUTSIDE_WORKSPACE");
  }

  private isInside(base: string, candidate: string): boolean {
    const root = resolve(base);
    const target = resolve(candidate);
    return target === root || target.startsWith(`${root}${sep}`);
  }

  private validateTaskId(taskId: string): void {
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(taskId)) throw new WorkspaceSecurityError("Invalid task identifier.", "INVALID_PATH");
  }
}
