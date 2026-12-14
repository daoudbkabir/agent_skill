import { mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { WorkspaceManager, WorkspaceSecurityError } from "../../src/modules/workspace/index.js";

const roots: string[] = [];
const create = async () => { const root = await mkdtemp(join(tmpdir(), "agent-skill-test-")); roots.push(root); return new WorkspaceManager({ rootDir: root, maxFileBytes: 32 }); };
afterEach(async () => { await Promise.all(roots.splice(0).map(async (root) => { const { rm } = await import("node:fs/promises"); await rm(root, { recursive: true, force: true }); })); });

test("creates task-specific workspaces and prevents traversal", async () => {
  const manager = await create();
  const first = await manager.create("task-one");
  const second = await manager.create("task-two");
  assert.notEqual(first, second);
  await manager.write(first, "notes/a.txt", "private task one");
  assert.throws(() => manager.resolvePath(first, "../outside.txt"), (error: unknown) => error instanceof WorkspaceSecurityError && error.code === "PATH_OUTSIDE_WORKSPACE");
  assert.equal((await manager.read(first, "notes/a.txt")).toString(), "private task one");
  await assert.rejects(() => manager.read(second, "notes/a.txt"));
});

test("rejects oversized files and symlinks escaping the workspace", async () => {
  const manager = await create();
  const workspace = await manager.create("task-safe");
  await assert.rejects(() => manager.write(workspace, "large.txt", "123456789012345678901234567890123"), (error: unknown) => error instanceof WorkspaceSecurityError && error.code === "FILE_TOO_LARGE");
  const outside = join(workspace, "..", "outside.txt");
  const link = join(workspace, "link.txt");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(outside, "secret");
  await symlink(outside, link);
  await assert.rejects(() => manager.read(workspace, "link.txt"), (error: unknown) => error instanceof WorkspaceSecurityError && error.code === "PATH_OUTSIDE_WORKSPACE");
});
