import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorkerRuntime } from "../../src/modules/workers/runtime.js";
import {
  detectCapabilityGaps,
  FileSkillRegistry,
  GitHubSkillDiscovery,
  SkillAcquisitionService,
  SkillManifestSchema,
  type SkillProposal
} from "../../src/modules/skills/index.js";

const commit = "a".repeat(40);
const proposal: SkillProposal = {
  repository: "owner/safe-skill",
  commit,
  license: "MIT",
  capabilities: ["skills.echo"],
  dependencies: [],
  permissions: ["skills.echo"],
  explanation: "Provides the requested echo adapter.",
  securityFindings: ["Source-level security scan is pending approval and acquisition."],
  limitations: []
};

function manifest(sourceProposal: SkillProposal = proposal, version = "1.0.0", operation = "echo", permission = "skills.echo") {
  return {
    id: "safe-skill",
    version,
    name: "Safe Skill",
    description: "A declarative worker adapter.",
    source: { repository: sourceProposal.repository, commit: sourceProposal.commit },
    license: "MIT",
    capabilities: [permission],
    inputSchema: operation === "echo"
      ? { type: "object" }
      : { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
    outputSchema: { type: operation === "echo" ? "object" : "string" },
    dependencies: [],
    runtime: { kind: "worker-operation", operation },
    permissions: [permission]
  };
}

function makeFetcher(files = new Map([
  ["skill.json", Buffer.from(JSON.stringify(manifest()))],
  ["LICENSE", Buffer.from("MIT License\nPermission is hereby granted, free of charge.")],
  ["README.md", Buffer.from("# Safe skill")],
  ["index.js", Buffer.from("export const skill = true;")]
]), mutateTree?: (entries: Array<Record<string, unknown>>) => Array<Record<string, unknown>>) {
  const hashes = new Map([...files].map(([path, content]) => [path, content]));
  const treeSha = "9".repeat(40);
  const entries = [...files].map(([path, content]) => ({
    path, mode: "100644", type: "blob",
    sha: createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex"),
    size: content.length
  }));
  const treeEntries = mutateTree ? mutateTree(entries) : entries;
  return async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    if (url.includes("/commits/")) return Response.json({
      sha: url.split("/").at(-1),
      commit: { tree: { sha: treeSha } }
    });
    if (url.includes("/git/trees/")) return Response.json({ sha: treeSha, truncated: false, tree: treeEntries });
    const blobSha = url.split("/").at(-1) ?? "";
    const entry = entries.find((item) => item.sha === blobSha);
    const content = entry ? hashes.get(entry.path) : undefined;
    if (!content) return new Response("not found", { status: 404 });
    return Response.json({ encoding: "base64", content: content.toString("base64"), size: content.length });
  };
}

async function createApprovedService(root: string, fetcher = makeFetcher()) {
  const registry = new FileSkillRegistry(join(root, "registry.json"));
  const acquisition = new SkillAcquisitionService(registry, join(root, "installed"), undefined, fetcher);
  const approval = await registry.requestApproval(proposal);
  await registry.decideApproval(approval.id, "approved", "human", approval.digest);
  return { registry, acquisition, approval };
}

test("reports missing capabilities from enabled skills and registered tools only", () => {
  assert.deepEqual(detectCapabilityGaps(
    ["browser.navigate", "filesystem.write", "filesystem.write"],
    [{ capabilities: ["browser.navigate"], state: "disabled" }],
    ["filesystem.write"]
  ), {
    requested: ["browser.navigate", "filesystem.write"],
    available: ["filesystem.write"],
    missing: ["browser.navigate"]
  });
});

test("ranks GitHub candidates using compatibility, maintenance, stars and permissive license", async () => {
  const calls: string[] = [];
  const fetcher = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/search/repositories")) return Response.json({ items: [
      { full_name: "owner/match", html_url: "https://github.com/owner/match", description: "filesystem echo skill", stargazers_count: 20, pushed_at: "2026-12-01T00:00:00Z", license: { spdx_id: "MIT" }, topics: ["filesystem"] },
      { full_name: "owner/weak", html_url: "https://github.com/owner/weak", description: "unrelated", stargazers_count: 0, pushed_at: "2020-01-01T00:00:00Z", license: { spdx_id: "NOASSERTION" }, topics: [] }
    ] });
    const name = url.includes("/match/") ? "match" : "weak";
    if (url.includes("/releases/latest")) return name === "match"
      ? Response.json({ tag_name: "v1.0.0", published_at: "2026-11-01T00:00:00Z" })
      : new Response("no release", { status: 404 });
    if (url.includes("/git/trees/")) return Response.json({
      truncated: false,
      tree: [{ path: "README.md" }, { path: "tests/example.test.js" }, { path: "package.json" }]
    });
    return Response.json([{ sha: (name === "match" ? "b" : "c").repeat(40), commit: { committer: { date: "2026-12-01T00:00:00Z" } } }]);
  };
  const candidates = await new GitHubSkillDiscovery(undefined, fetcher).search("filesystem echo", ["filesystem.write"]);
  assert.equal(candidates[0]?.repository, "owner/match");
  assert.equal(candidates[0]?.license, "MIT");
  assert.equal(candidates[0]?.commit, "b".repeat(40));
  assert.equal(candidates[0]?.latestRelease?.tag, "v1.0.0");
  assert.ok(candidates[0]!.evidence.some((item) => item.includes("Test-related files")));
  assert.ok(candidates[0]!.score > candidates[1]!.score);
  assert.ok(calls.length >= 3);
  assert.ok(candidates[0]!.limitations.some((item) => item.includes("not been downloaded")));
});

test("rejects malformed or malicious skill manifests before accepting them", () => {
  assert.equal(SkillManifestSchema.safeParse(manifest()).success, true);
  assert.equal(SkillManifestSchema.safeParse({ ...manifest(), id: "../escape" }).success, false);
  assert.equal(SkillManifestSchema.safeParse({ ...manifest(), runtime: { kind: "worker-operation", operation: "arbitrary-code" } }).success, false);
  assert.equal(SkillManifestSchema.safeParse({ ...manifest(), permissions: [] }).success, false);
});

test("requires a matching, unexpired human approval before downloading an exact pinned revision", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-approval-"));
  try {
    const { registry, acquisition, approval } = await createApprovedService(root);
    await assert.rejects(() => acquisition.install(approval.id, { ...proposal, commit: "f".repeat(40) }, approval.digest), /does not exactly match|digest/i);
    await assert.rejects(() => acquisition.install("00000000-0000-4000-8000-000000000000", proposal, approval.digest), /not match the recorded approval|not found/i);
    const installed = await acquisition.install(approval.id, proposal, approval.digest);
    assert.equal(installed.state, "installed");
    assert.equal(installed.validationStatus, "valid");
    assert.equal(installed.manifest.source.commit, commit);
    assert.equal(installed.provenance.files, 4);
    assert.equal((await registry.read()).approvals[0]?.status, "consumed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejected and absent approvals never acquire a skill", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-rejected-"));
  let requests = 0;
  const fetcher: typeof fetch = async () => {
    requests += 1;
    return new Response("unexpected acquisition", { status: 500 });
  };
  try {
    const registry = new FileSkillRegistry(join(root, "registry.json"));
    const acquisition = new SkillAcquisitionService(registry, join(root, "installed"), undefined, fetcher);
    await assert.rejects(() => acquisition.install("00000000-0000-4000-8000-000000000000", proposal, "0".repeat(64)), /not match the recorded approval|not found/);
    const approval = await registry.requestApproval(proposal);
    await registry.decideApproval(approval.id, "rejected", "human", approval.digest);
    await assert.rejects(() => acquisition.install(approval.id, proposal, approval.digest), /rejected/);
    assert.equal(requests, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("expires approvals and rejects repository revision, path traversal and install-hook attacks", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-attacks-"));
  try {
    const registry = new FileSkillRegistry(join(root, "registry.json"));
    const expired = await registry.requestApproval(proposal, 1_000, new Date("2026-01-01T00:00:00Z"));
    await registry.decideApproval(expired.id, "approved", "human", expired.digest, new Date("2026-01-01T00:00:00Z"));
    await assert.rejects(
      () => registry.consumeApproval(expired.id, proposal, new Date("2026-01-01T00:00:02Z")),
      /expired/
    );
    assert.equal((await registry.read()).approvals[0]?.status, "expired");

    const pathApproval = await registry.requestApproval(proposal);
    await registry.decideApproval(pathApproval.id, "approved", "human", pathApproval.digest);
    const traversal = makeFetcher(undefined, (entries) => [...entries, { path: "../escape.js", mode: "100644", type: "blob", sha: "1".repeat(40), size: 2 }]);
    const unsafe = new SkillAcquisitionService(registry, join(root, "installed"), undefined, traversal);
    await assert.rejects(() => unsafe.install(pathApproval.id, proposal, pathApproval.digest), /unsafe path/);

    const hooksFiles = new Map([
      ["skill.json", Buffer.from(JSON.stringify(manifest()))],
      ["LICENSE", Buffer.from("MIT License\nPermission is hereby granted, free of charge.")],
      ["package.json", Buffer.from(JSON.stringify({ scripts: { postinstall: "echo compromised" } }))],
      ["index.js", Buffer.from("export const skill = true;")]
    ]);
    const hookApproval = await registry.requestApproval(proposal);
    await registry.decideApproval(hookApproval.id, "approved", "human", hookApproval.digest);
    const unsafeHooks = new SkillAcquisitionService(registry, join(root, "installed"), undefined, makeFetcher(hooksFiles));
    await assert.rejects(() => unsafeHooks.install(hookApproval.id, proposal, hookApproval.digest), /script|hook|suspicious/i);
    assert.ok((await registry.read()).activities.every((item) => item.state === "failed"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a mismatched pinned revision, license, symlink entry, and unsupported dependencies", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-integrity-"));
  try {
    const registry = new FileSkillRegistry(join(root, "registry.json"));
    const installAttempt = async (
      candidate: SkillProposal,
      source: ReturnType<typeof makeFetcher>
    ) => {
      const approval = await registry.requestApproval(candidate);
      await registry.decideApproval(approval.id, "approved", "human", approval.digest);
      return new SkillAcquisitionService(registry, join(root, "installed"), undefined, source)
        .install(approval.id, candidate, approval.digest);
    };
    const candidate: SkillProposal = { ...proposal, repository: "owner/revision-check", commit: "d".repeat(40) };
    const revisionFiles = new Map([
      ["skill.json", Buffer.from(JSON.stringify(manifest(candidate)))],
      ["LICENSE", Buffer.from("MIT License\nPermission is hereby granted, free of charge.")],
      ["README.md", Buffer.from("# Revision check")]
    ]);
    const validFetcher = makeFetcher(revisionFiles);
    const wrongRevision: typeof fetch = async (input) => {
      if (String(input).includes("/commits/")) return Response.json({
        sha: candidate.commit,
        commit: { tree: { sha: "e".repeat(40) } }
      });
      return validFetcher(input);
    };
    await assert.rejects(    () => installAttempt(candidate, wrongRevision), /tree does not match the approved commit/);

    const licenseCandidate = { ...candidate, repository: "owner/license-check", commit: "f".repeat(40) };
    const licenseFiles = new Map([
      ["skill.json", Buffer.from(JSON.stringify(manifest(licenseCandidate)))],
      ["LICENSE", Buffer.from("GPL version 3")],
      ["README.md", Buffer.from("# License check")]
    ]);
    await assert.rejects(
      () => installAttempt(licenseCandidate, makeFetcher(licenseFiles)),
      /license file is missing or does not match/
    );

    const linkCandidate = { ...candidate, repository: "owner/link-check", commit: "1".repeat(40) };
    const linkFiles = new Map([
      ["skill.json", Buffer.from(JSON.stringify(manifest(linkCandidate)))],
      ["LICENSE", Buffer.from("MIT License\nPermission is hereby granted, free of charge.")]
    ]);
    const linkTree = makeFetcher(linkFiles, (entries) =>
      entries.map((entry) => entry.path === "LICENSE" ? { ...entry, mode: "120000" } : entry)
    );
    await assert.rejects(() => installAttempt(linkCandidate, linkTree), /symlink/);

    const dependencyCandidate = {
      ...candidate,
      repository: "owner/dependency-check",
      commit: "2".repeat(40),
      dependencies: [{ name: "untrusted-package", version: "1.2.3" }]
    };
    const dependencyManifest = {
      ...manifest(dependencyCandidate),
      dependencies: dependencyCandidate.dependencies
    };
    const dependencyFiles = new Map([
      ["skill.json", Buffer.from(JSON.stringify(dependencyManifest))],
      ["LICENSE", Buffer.from("MIT License\nPermission is hereby granted, free of charge.")],
      ["package.json", Buffer.from(JSON.stringify({ dependencies: { "untrusted-package": "1.2.3" } }))]
    ]);
    await assert.rejects(
      () => installAttempt(dependencyCandidate, makeFetcher(dependencyFiles)),
      /External skill dependencies are not installed/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses a persistent registry and prevents duplicate installs", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-duplicate-"));
  try {
    const first = await createApprovedService(root);
    const installation = await first.acquisition.install(first.approval.id, proposal, first.approval.digest);
    const registry = new FileSkillRegistry(join(root, "registry.json"));
    assert.equal((await registry.read()).installations[0]?.manifest.id, "safe-skill");
    const next = await registry.requestApproval(proposal);
    await registry.decideApproval(next.id, "approved", "human", next.digest);
    const second = new SkillAcquisitionService(registry, join(root, "installed"), undefined, makeFetcher());
    await assert.rejects(() => second.install(next.id, proposal, next.digest), /already installed/);
    assert.equal(installation.state, "installed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rolls back to a previously installed version only after approval", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-rollback-"));
  const v1Proposal: SkillProposal = { ...proposal, commit: "3".repeat(40), explanation: "Install first revision." };
  const v2Proposal: SkillProposal = { ...proposal, commit: "4".repeat(40), explanation: "Install second revision." };
  const filesFor = (candidate: SkillProposal, version: string) => new Map([
    ["skill.json", Buffer.from(JSON.stringify(manifest(candidate, version)))],
    ["LICENSE", Buffer.from("MIT License\nPermission is hereby granted, free of charge.")],
    ["README.md", Buffer.from(`# ${version}`)]
  ]);
  const fetchers = [
    { sha: v1Proposal.commit, fetcher: makeFetcher(filesFor(v1Proposal, "1.0.0")) },
    { sha: v2Proposal.commit, fetcher: makeFetcher(filesFor(v2Proposal, "2.0.0")) }
  ];
  const skillFetcher: typeof fetch = async (input) => {
    const url = String(input);
    const pinned = fetchers.find(({ sha }) => url.includes(sha));
    if (pinned) return pinned.fetcher(input);
    for (const item of fetchers) {
      const response = await item.fetcher(input);
      if (response.ok) return response;
    }
    return new Response("not found", { status: 404 });
  };
  const runtime = createWorkerRuntime({ workspaceRoot: join(root, "workspaces"), skillRoot: join(root, "skills"), skillFetcher });
  try {
    const firstApproval = await runtime.skills.registry.requestApproval(v1Proposal);
    await runtime.skills.registry.decideApproval(firstApproval.id, "approved", "human", firstApproval.digest);
    await runtime.skills.acquisition.install(firstApproval.id, v1Proposal, firstApproval.digest);
    const enableFirst = await runtime.skills.lifecycle.requestEnableApproval("safe-skill", "1.0.0", "Enable first revision.");
    await runtime.skills.registry.decideApproval(enableFirst.id, "approved", "human", enableFirst.digest);
    await runtime.skills.lifecycle.enable("safe-skill", "1.0.0", enableFirst.id, enableFirst.digest);

    const updateApproval = await runtime.skills.registry.requestApproval(v2Proposal);
    await runtime.skills.registry.decideApproval(updateApproval.id, "approved", "human", updateApproval.digest);
    const updated = await runtime.skills.lifecycle.update(
      "safe-skill", "1.0.0", "safe-skill", "2.0.0",
      updateApproval.id, v2Proposal, updateApproval.digest
    );
    assert.equal(updated.state, "installed");
    const enable = await runtime.skills.lifecycle.requestEnableApproval("safe-skill", "2.0.0", "Enable second revision.");
    await runtime.skills.registry.decideApproval(enable.id, "approved", "human", enable.digest);
    await runtime.skills.lifecycle.enable("safe-skill", "2.0.0", enable.id, enable.digest);

    const rollback = await runtime.skills.lifecycle.requestRollbackApproval("safe-skill", "2.0.0", "1.0.0", "Restore reviewed first revision.");
    await runtime.skills.registry.decideApproval(rollback.id, "approved", "human", rollback.digest);
    const restored = await runtime.skills.lifecycle.rollback("safe-skill", "2.0.0", "1.0.0", rollback.id, rollback.digest);
    assert.equal(restored.state, "enabled");
    const versions = (await runtime.skills.registry.read()).installations;
    assert.equal(versions.find((item) => item.manifest.version === "2.0.0")?.state, "disabled");
    assert.equal(versions.find((item) => item.manifest.version === "1.0.0")?.state, "enabled");
  } finally {
    await runtime.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("enables only after a separate approval, enforces declared capabilities, and uninstalls only its artifact", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-runtime-"));
  const workspaceRoot = join(root, "workspaces");
  const skillRoot = join(root, "skills");
  let runtime: ReturnType<typeof createWorkerRuntime> | undefined;
  try {
    const activeRuntime = createWorkerRuntime({ workspaceRoot, skillRoot, skillFetcher: makeFetcher() });
    runtime = activeRuntime;
    const skillApproval = await activeRuntime.skills.registry.requestApproval(proposal);
    await activeRuntime.skills.registry.decideApproval(skillApproval.id, "approved", "human", skillApproval.digest);
    await activeRuntime.skills.acquisition.install(skillApproval.id, proposal, skillApproval.digest);
    const enableApproval = await activeRuntime.skills.lifecycle.requestEnableApproval("safe-skill", "1.0.0", "Enable the exact reviewed adapter.");
    await activeRuntime.skills.registry.decideApproval(enableApproval.id, "approved", "human", enableApproval.digest);
    await activeRuntime.skills.lifecycle.enable("safe-skill", "1.0.0", enableApproval.id, enableApproval.digest);
    assert.deepEqual(await activeRuntime.skills.lifecycle.detectGaps(["skills.echo"], []), {
      requested: ["skills.echo"], available: ["skills.echo"], missing: []
    });
    await activeRuntime.session.startTask("skill-task");

    await assert.rejects(() => activeRuntime.skills.lifecycle.invoke({
      skillId: "safe-skill", version: "1.0.0", taskId: "skill-task", agentId: "agent",
      actorId: "human", operation: "echo", input: { value: "hi" }
    }), (error: unknown) => error instanceof Error && error.message.includes("task-scoped capability"));

    activeRuntime.capabilities.grant({ taskId: "skill-task", agentId: "agent", capability: "skills.echo", grantedBy: "policy" });
    const result = await activeRuntime.skills.lifecycle.invoke({
      skillId: "safe-skill", version: "1.0.0", taskId: "skill-task", agentId: "agent",
      actorId: "human", operation: "echo", input: { value: "hi" }
    });
    assert.deepEqual(result, { skillId: "safe-skill", version: "1.0.0", operation: "echo", result: { value: "hi" } });
    const audit = await activeRuntime.audit.list({ taskId: "skill-task", agentId: "agent" });
    assert.ok(audit.some((item) => item.outcome === "permission_denied"));
    assert.ok(audit.some((item) => item.outcome === "permission_allowed"));
    assert.ok(audit.some((item) => item.toolId === "skill.safe-skill.invoke" && item.outcome === "executed"));

    await writeFile(join(skillRoot, "unrelated.txt"), "preserve");
    const uninstallApproval = await activeRuntime.skills.lifecycle.requestUninstallApproval("safe-skill", "1.0.0", "Remove this skill only.");
    await activeRuntime.skills.registry.decideApproval(uninstallApproval.id, "approved", "human", uninstallApproval.digest);
    await activeRuntime.skills.lifecycle.uninstall("safe-skill", "1.0.0", uninstallApproval.id, uninstallApproval.digest);
    assert.equal(await readFile(join(skillRoot, "unrelated.txt"), "utf8"), "preserve");
    assert.equal((await activeRuntime.skills.registry.read()).installations.find((item) => item.manifest.id === "safe-skill")?.state, "removed");
  } finally {
    await runtime?.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps skill filesystem execution inside the invoking task workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-isolation-"));
  const workspaceRoot = join(root, "workspaces");
  const skillRoot = join(root, "skills");
  const fileProposal: SkillProposal = {
    ...proposal,
    repository: "owner/reader-skill",
    capabilities: ["filesystem.read"],
    permissions: ["filesystem.read"]
  };
  const skillFiles = new Map([
    ["skill.json", Buffer.from(JSON.stringify(manifest(fileProposal, "1.0.0", "filesystem.read", "filesystem.read")))],
    ["LICENSE", Buffer.from("MIT License\nPermission is hereby granted, free of charge.")],
    ["README.md", Buffer.from("# Workspace reader")]
  ]);
  const runtime = createWorkerRuntime({ workspaceRoot, skillRoot, skillFetcher: makeFetcher(skillFiles) });
  try {
    const installApproval = await runtime.skills.registry.requestApproval(fileProposal);
    await runtime.skills.registry.decideApproval(installApproval.id, "approved", "human", installApproval.digest);
    await runtime.skills.acquisition.install(installApproval.id, fileProposal, installApproval.digest);
    const enableApproval = await runtime.skills.lifecycle.requestEnableApproval("safe-skill", "1.0.0", "Enable the isolated reader.");
    await runtime.skills.registry.decideApproval(enableApproval.id, "approved", "human", enableApproval.digest);
    await runtime.skills.lifecycle.enable("safe-skill", "1.0.0", enableApproval.id, enableApproval.digest);

    const taskAWorkspace = await runtime.session.startTask("isolated-task-a");
    const taskBWorkspace = await runtime.session.startTask("isolated-task-b");
    await writeFile(join(taskAWorkspace, "private.txt"), "task A secret");
    await writeFile(join(taskBWorkspace, "private.txt"), "task B data");
    runtime.capabilities.grant({ taskId: "isolated-task-b", agentId: "agent", capability: "filesystem.read", grantedBy: "policy" });
    const result = await runtime.skills.lifecycle.invoke({
      skillId: "safe-skill",
      version: "1.0.0",
      taskId: "isolated-task-b",
      agentId: "agent",
      actorId: "human",
      operation: "filesystem.read",
      input: { path: "private.txt" }
    });
    assert.deepEqual(result, { skillId: "safe-skill", version: "1.0.0", operation: "filesystem.read", result: "task B data" });
    await assert.rejects(() => runtime.skills.lifecycle.invoke({
      skillId: "safe-skill",
      version: "1.0.0",
      taskId: "isolated-task-b",
      agentId: "agent",
      actorId: "human",
      operation: "filesystem.read",
      input: { path: "../isolated-task-a/private.txt" }
    }), /escapes|invalid workspace path|worker/i);
  } finally {
    await runtime.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
