import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

export class WorkspaceSecurityError extends Error {
  constructor(message: string, readonly code: "PATH_OUTSIDE_WORKSPACE" | "FILE_TOO_LARGE" | "INVALID_PATH" | "WORKSPACE_NOT_FOUND") {
    super(message);
    this.name = "WorkspaceSecurityError";
  }
}

export interface WorkspaceOptions {
  rootDir: string;
  maxFileBytes?: number;
  maxFiles?: number;
}

export interface WorkspaceEntry { name: string; type: "file" | "directory"; size: number; }

export class WorkspaceManager {
  private readonly rootDir: string;
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;
  private readonly workspaces = new Set<string>();

  constructor(options: WorkspaceOptions) {
    this.rootDir = resolve(options.rootDir);
    this.maxFileBytes = options.maxFileBytes ?? 5 * 1024 * 1024;
    this.maxFiles = options.maxFiles ?? 1_000;
    if (!Number.isSafeInteger(this.maxFileBytes) || this.maxFileBytes < 1) throw new Error("maxFileBytes must be positive.");
    if (!Number.isSafeInteger(this.maxFiles) || this.maxFiles < 1) throw new Error("maxFiles must be positive.");
  }

  async create(taskId: string): Promise<string> {
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(taskId)) throw new WorkspaceSecurityError("Invalid task identifier.", "INVALID_PATH");
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    const workspace = await mkdtemp(join(this.rootDir, `${taskId}-`));
    this.workspaces.add(resolve(workspace));
    return workspace;
  }

  async cleanup(workspace: string): Promise<void> {
    const safe = resolve(workspace);
    if (!this.workspaces.has(safe)) throw new WorkspaceSecurityError("Workspace is not managed by this instance.", "WORKSPACE_NOT_FOUND");
    this.workspaces.delete(safe);
    await rm(safe, { recursive: true, force: true });
  }

  assertManaged(workspace: string): void {
    if (!this.workspaces.has(resolve(workspace))) throw new WorkspaceSecurityError("Workspace is not managed by this instance.", "WORKSPACE_NOT_FOUND");
  }

  resolvePath(workspace: string, relativePath: string): string {
    this.assertManaged(workspace);
    if (!relativePath || relativePath.includes("\0")) throw new WorkspaceSecurityError("Invalid workspace path.", "INVALID_PATH");
    const base = resolve(workspace);
    const candidate = resolve(base, relativePath);
    const escaped = candidate !== base && !candidate.startsWith(`${base}${sep}`);
    if (escaped) throw new WorkspaceSecurityError("Path escapes the task workspace.", "PATH_OUTSIDE_WORKSPACE");
    return candidate;
  }

  async write(workspace: string, relativePath: string, content: string | Uint8Array): Promise<{ path: string; bytes: number }> {
    const path = this.resolvePath(workspace, relativePath);
    const data = typeof content === "string" ? Buffer.from(content) : Buffer.from(content);
    if (data.byteLength > this.maxFileBytes) throw new WorkspaceSecurityError("File exceeds the workspace size limit.", "FILE_TOO_LARGE");
    const parent = resolve(path, "..");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await writeFile(path, data, { mode: 0o600, flag: "w" });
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
      const entryPath = join(path, entry.name);
      const info = await stat(entryPath);
      return { name: relative(workspace, entryPath), type: entry.isDirectory() ? "directory" : "file", size: info.size } satisfies WorkspaceEntry;
    }));
  }

  private async safeExistingPath(workspace: string, relativePath: string): Promise<string> {
    const path = this.resolvePath(workspace, relativePath);
    const base = await realpath(workspace);
    const actual = await realpath(path).catch(() => { throw new WorkspaceSecurityError("Workspace path does not exist.", "INVALID_PATH"); });
    const escaped = actual !== base && !actual.startsWith(`${base}${sep}`);
    if (escaped) throw new WorkspaceSecurityError("Symlink resolves outside the task workspace.", "PATH_OUTSIDE_WORKSPACE");
    return actual;
  }
}
