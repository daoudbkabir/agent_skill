import { constants } from "node:fs";
import { mkdir, open, realpath, readdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { relative, resolve, sep } from "node:path";

export class WorkspaceSecurityError extends Error {
  constructor(message: string, readonly code: "PATH_OUTSIDE_WORKSPACE" | "FILE_TOO_LARGE" | "INVALID_PATH" | "WORKSPACE_NOT_FOUND" | "TASK_NOT_ASSIGNED") {
    super(message);
    this.name = "WorkspaceSecurityError";
  }
}

export interface WorkspaceOptions { rootDir: string; maxFileBytes?: number; maxFiles?: number; }
export interface WorkspaceEntry { name: string; type: "file" | "directory"; size: number; }

const NO_FOLLOW = constants.O_NOFOLLOW;
const DIRECTORY_FLAGS = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (NO_FOLLOW ?? 0);

export class WorkspaceManager {
  private readonly rootDir: string;
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;
  private readonly workspaces = new Set<string>();
  private readonly taskWorkspaces = new Map<string, string>();
  private readonly creatingTasks = new Set<string>();

  constructor(options: WorkspaceOptions) {
    this.rootDir = resolve(options.rootDir);
    this.maxFileBytes = options.maxFileBytes ?? 5 * 1024 * 1024;
    this.maxFiles = options.maxFiles ?? 1_000;
    if (!Number.isSafeInteger(this.maxFileBytes) || this.maxFileBytes < 1) throw new Error("maxFileBytes must be positive.");
    if (!Number.isSafeInteger(this.maxFiles) || this.maxFiles < 1) throw new Error("maxFiles must be positive.");
  }

  async create(taskId: string): Promise<string> {
    this.validateTaskId(taskId);
    if (this.taskWorkspaces.has(taskId) || this.creatingTasks.has(taskId)) throw new WorkspaceSecurityError("Task already has a workspace.", "TASK_NOT_ASSIGNED");
    this.creatingTasks.add(taskId);
    try {
      await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
      const root = await this.openRoot();
      const workspaceName = `${taskId}-${randomUUID()}`;
      const workspace = resolve(this.rootDir, workspaceName);
      try {
        await mkdir(`/proc/self/fd/${root.fd}/${workspaceName}`, { mode: 0o700 });
      } finally {
        await root.close();
      }
      this.assertInsideRoot(workspace);
      this.workspaces.add(workspace);
      this.taskWorkspaces.set(taskId, workspace);
      return workspace;
    } finally {
      this.creatingTasks.delete(taskId);
    }
  }

  workspaceForTask(taskId: string): string {
    const workspace = this.taskWorkspaces.get(taskId);
    if (!workspace) throw new WorkspaceSecurityError("The task has no server-assigned workspace.", "TASK_NOT_ASSIGNED");
    this.assertManaged(workspace);
    return workspace;
  }

  hasTask(taskId: string): boolean { return this.taskWorkspaces.has(taskId); }
  taskIds(): string[] { return [...this.taskWorkspaces.keys()]; }

  async cleanupTask(taskId: string): Promise<void> {
    const workspace = this.taskWorkspaces.get(taskId);
    if (!workspace) return;
    await this.cleanup(workspace);
    this.taskWorkspaces.delete(taskId);
  }

  async cleanup(workspace: string): Promise<void> {
    const safe = resolve(workspace);
    this.assertManaged(safe);
    const root = await this.openRoot();
    try {
      const name = relative(this.rootDir, safe);
      if (!name || name.includes(sep) || name === "..") throw new WorkspaceSecurityError("Invalid managed workspace path.", "PATH_OUTSIDE_WORKSPACE");
      // rm is anchored to the held root descriptor. Replacing the workspace entry with a
      // symlink can at most remove that link; it cannot redirect recursive deletion.
      await rm(`/proc/self/fd/${root.fd}/${name}`, { recursive: true, force: true });
    } finally {
      await root.close();
    }
    this.workspaces.delete(safe);
    for (const [taskId, assigned] of this.taskWorkspaces) if (assigned === safe) this.taskWorkspaces.delete(taskId);
  }

  assertManaged(workspace: string): void {
    const safe = resolve(workspace);
    if (!this.workspaces.has(safe)) throw new WorkspaceSecurityError("Workspace is not managed by this instance.", "WORKSPACE_NOT_FOUND");
    this.assertInsideRoot(safe);
  }

  resolvePath(workspace: string, relativePath: string): string {
    this.assertManaged(workspace);
    if (!relativePath || relativePath.includes(String.fromCharCode(0))) throw new WorkspaceSecurityError("Invalid workspace path.", "INVALID_PATH");
    const base = resolve(workspace);
    const candidate = resolve(base, relativePath);
    if (!this.isInside(base, candidate)) throw new WorkspaceSecurityError("Path escapes the task workspace.", "PATH_OUTSIDE_WORKSPACE");
    return candidate;
  }

  async write(workspace: string, relativePath: string, content: string | Uint8Array): Promise<{ path: string; bytes: number }> {
    const names = this.pathParts(relativePath);
    const data = Buffer.from(content);
    if (data.byteLength > this.maxFileBytes) throw new WorkspaceSecurityError("File exceeds the workspace size limit.", "FILE_TOO_LARGE");
    const { handles, parent } = await this.openParent(workspace, names, true);
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const target = `/proc/self/fd/${parent.fd}/${names[names.length - 1]}`;
      file = await this.openDescriptor(target, constants.O_WRONLY | constants.O_CREAT | (NO_FOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
      const info = await file.stat();
      if (!info.isFile()) throw new WorkspaceSecurityError("Only regular files may be written.", "INVALID_PATH");
      await file.truncate(0);
      await file.writeFile(data);
      return { path: relative(workspace, resolve(workspace, ...names)), bytes: data.byteLength };
    } finally {
      if (file) await file.close().catch(() => undefined);
      await this.closeHandles(handles);
    }
  }

  async read(workspace: string, relativePath: string): Promise<Buffer> {
    const names = this.pathParts(relativePath);
    const { handles, parent } = await this.openParent(workspace, names, false);
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      file = await this.openDescriptor(`/proc/self/fd/${parent.fd}/${names[names.length - 1]}`, constants.O_RDONLY | (NO_FOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const info = await file.stat();
      if (!info.isFile()) throw new WorkspaceSecurityError("Only regular files may be read.", "INVALID_PATH");
      if (info.size > this.maxFileBytes) throw new WorkspaceSecurityError("File exceeds the workspace size limit.", "FILE_TOO_LARGE");
      const buffer = Buffer.alloc(this.maxFileBytes + 1);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const result = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      if (bytesRead > this.maxFileBytes) throw new WorkspaceSecurityError("File exceeds the workspace size limit.", "FILE_TOO_LARGE");
      return buffer.subarray(0, bytesRead);
    } finally {
      if (file) await file.close().catch(() => undefined);
      await this.closeHandles(handles);
    }
  }

  async list(workspace: string, relativePath = "."): Promise<WorkspaceEntry[]> {
    this.assertManaged(workspace);
    const names = relativePath === "." || relativePath === "" ? [] : this.pathParts(relativePath, true);
    const handles = [await this.openWorkspace(workspace)];
    let directory = handles[0]!;
    try {
      for (const name of names) {
        const next = await this.openDescriptor(`/proc/self/fd/${directory.fd}/${name}`, DIRECTORY_FLAGS);
        if (!(await next.stat()).isDirectory()) {
          await next.close();
          throw new WorkspaceSecurityError("Only workspace directories may be listed.", "INVALID_PATH");
        }
        handles.push(next);
        directory = next;
      }
      const entries = await readdir(`/proc/self/fd/${directory.fd}`, { withFileTypes: true });
      if (entries.length > this.maxFiles) throw new WorkspaceSecurityError("Workspace file count exceeds the limit.", "FILE_TOO_LARGE");
      const result: WorkspaceEntry[] = [];
      for (const entry of entries) {
        if (entry.isSymbolicLink()) throw new WorkspaceSecurityError("Symbolic links are not allowed in workspace listings.", "INVALID_PATH");
        const flags = entry.isDirectory() ? DIRECTORY_FLAGS : constants.O_RDONLY | (NO_FOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
        const child = await this.openDescriptor(`/proc/self/fd/${directory.fd}/${entry.name}`, flags);
        try {
          const info = await child.stat();
          if (entry.isDirectory() ? !info.isDirectory() : !info.isFile()) throw new WorkspaceSecurityError("Only regular files and directories may be listed.", "INVALID_PATH");
          result.push({ name: relative(workspace, resolve(workspace, ...names, entry.name)), type: entry.isDirectory() ? "directory" : "file", size: info.size });
        } finally {
          await child.close();
        }
      }
      return result;
    } finally {
      await this.closeHandles(handles);
    }
  }

  private async openRoot() {
    if (process.platform !== "linux" || NO_FOLLOW === undefined || constants.O_DIRECTORY === undefined) {
      throw new WorkspaceSecurityError("Descriptor-anchored workspace operations require Linux /proc/self/fd and O_NOFOLLOW support.", "INVALID_PATH");
    }
    const canonical = await realpath(this.rootDir);
    if (canonical !== this.rootDir) throw new WorkspaceSecurityError("Workspace root must be a canonical, non-symlink path.", "PATH_OUTSIDE_WORKSPACE");
    const root = await this.openDescriptor(this.rootDir, DIRECTORY_FLAGS);
    if (!(await root.stat()).isDirectory()) {
      await root.close();
      throw new WorkspaceSecurityError("Workspace root is not a directory.", "INVALID_PATH");
    }
    return root;
  }

  private async openWorkspace(workspace: string) {
    this.assertManaged(workspace);
    const root = await this.openRoot();
    try {
      const name = relative(this.rootDir, resolve(workspace));
      if (!name || name.includes(sep) || name === "..") throw new WorkspaceSecurityError("Invalid managed workspace path.", "PATH_OUTSIDE_WORKSPACE");
      const handle = await this.openDescriptor(`/proc/self/fd/${root.fd}/${name}`, DIRECTORY_FLAGS);
      if (!(await handle.stat()).isDirectory()) {
        await handle.close();
        throw new WorkspaceSecurityError("Workspace is not a directory.", "INVALID_PATH");
      }
      return handle;
    } finally {
      await root.close();
    }
  }

  private async openParent(workspace: string, names: string[], createParents: boolean) {
    const handles = [await this.openWorkspace(workspace)];
    let parent = handles[0]!;
    try {
      for (const name of names.slice(0, -1)) {
        const target = `/proc/self/fd/${parent.fd}/${name}`;
        if (createParents) await mkdir(target, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
        const next = await this.openDescriptor(target, DIRECTORY_FLAGS);
        if (!(await next.stat()).isDirectory()) {
          await next.close();
          throw new WorkspaceSecurityError("Workspace path component is not a directory.", "INVALID_PATH");
        }
        handles.push(next);
        parent = next;
      }
      return { handles, parent };
    } catch (error) {
      await this.closeHandles(handles);
      throw error;
    }
  }

  private pathParts(relativePath: string, allowDot = false): string[] {
    if (!relativePath || relativePath.includes(String.fromCharCode(0)) || relativePath.startsWith("/") || /^[a-zA-Z]:/.test(relativePath)) {
      throw new WorkspaceSecurityError("Invalid workspace path.", "INVALID_PATH");
    }
    const names = relativePath.split("/");
    if (allowDot && names.length === 1 && names[0] === ".") return [];
    if (names.some((name) => !name || name === "." || name === "..")) throw new WorkspaceSecurityError("Workspace path escapes its root or is malformed.", "PATH_OUTSIDE_WORKSPACE");
    return names;
  }

  private async openDescriptor(path: string, flags: number, mode?: number) {
    try {
      return mode === undefined ? await open(path, flags) : await open(path, flags, mode);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as NodeJS.ErrnoException).code) : "";
      if (code === "ELOOP") throw new WorkspaceSecurityError("Symbolic links are not allowed in workspace paths.", "PATH_OUTSIDE_WORKSPACE");
      if (code === "ENOTDIR") throw new WorkspaceSecurityError("Workspace path component is not a directory.", "INVALID_PATH");
      throw error;
    }
  }

  private async closeHandles(handles: Array<Awaited<ReturnType<typeof open>>>): Promise<void> {
    for (const handle of handles.reverse()) await handle.close().catch(() => undefined);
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