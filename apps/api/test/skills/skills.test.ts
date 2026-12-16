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
  canonicalJson,
  evaluateCandidateScore,
  matchCapability,
  type SkillProposal
} from "../../src/modules/skills/index.js";

const commit = "a".repeat(40);
const defaultManifestDigest = createHash("sha256").update(canonicalJson({
  id: "safe-skill",
  version: "1.0.0",
  name: "Safe Skill",
  description: "A declarative worker adapter.",
  source: { repository: "owner/safe-skill", commit },
  license: "MIT",
  capabilities: ["skills.echo"],
  inputSchema: { type: "object" },
  outputSchema: { type: "object" },
  dependencies: [],
  runtime: { kind: "worker-operation", operation: "echo" },
  permissions: ["skills.echo"]
})).digest("hex");
const proposal: SkillProposal = {
  skillId: "safe-skill",
  manifestVersion: "1.0.0",
  repository: "owner/safe-skill",
  commit,
  license: "MIT",
  manifestDigest: defaultManifestDigest,
  requestedAction: "skill.install",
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

function digestManifest(value: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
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

test("matches structured capabilities exactly and rejects incidental or partial keywords", () => {
  assert.equal(matchCapability("filesystem.write", "filesystem.write"), "exact");
  assert.equal(matchCapability("filesystem_write", "filesystem-write"), "exact");
  assert.equal(matchCapability("filesystem.write", "filesystem"), "namespace");
  assert.equal(matchCapability("filesystem.read", "write"), "none");
  assert.equal(matchCapability("browser", "filesystem.write"), "none");
  assert.equal(matchCapability("filesystem.writer", "filesystem.write"), "none");
});

test("scores compatibility independently from stars and penalizes missing evidence", () => {
  const strong = evaluateCandidateScore({
    exactCapabilityMatches: 1, namespaceCapabilityMatches: 0, taskMatches: 4,
    totalTaskTerms: 4, stars: 1000, ageMonths: 2, license: "MIT",
    hasReadme: true, testFileCount: 8, testConfigCount: 2,
    dependencyCount: 2, runtimeSupported: true, hasRelease: true
  });
  const weak = evaluateCandidateScore({
    exactCapabilityMatches: 0, namespaceCapabilityMatches: 0, taskMatches: 0,
    totalTaskTerms: 4, stars: 100000, ageMonths: 36, license: "NOASSERTION",
    hasReadme: false, testFileCount: 0, testConfigCount: 0,
    dependencyCount: 50, runtimeSupported: false, hasRelease: false
  });
  assert.ok(strong.score > weak.score);
  assert.ok((strong.breakdown.stars ?? 0) <= 2);
  assert.ok((strong.breakdown.exactCapabilities ?? 0) > (weak.breakdown.exactCapabilities ?? 0));
  assert.ok((weak.breakdown.incompatibilityPenalty ?? 0) < 0);
  assert.ok((weak.breakdown.missingDocumentationPenalty ?? 0) < 0);
});

test("scores test files and test configuration independently", () => {
  assert.equal(
    evaluateCandidateScore({
      exactCapabilityMatches: 0, namespaceCapabilityMatches: 0, taskMatches: 0, totalTaskTerms: 0,
      stars: 0, ageMonths: 36, license: "NOASSERTION", hasReadme: false,
      testFileCount: 0, testConfigCount: 0, dependencyCount: 0, runtimeSupported: true, hasRelease: false
    }).breakdown.testFiles,
    0
  );
  assert.equal(evaluateCandidateScore({
    exactCapabilityMatches: 0, namespaceCapabilityMatches: 0, taskMatches: 0, totalTaskTerms: 0,
    stars: 0, ageMonths: 36, license: "MIT", hasReadme: true,
    testFileCount: -4, testConfigCount: -2, dependencyCount: 0, runtimeSupported: true, hasRelease: true
  }).breakdown.missingTestPenalty, -4);
  const five = evaluateCandidateScore({
    exactCapabilityMatches: 0, namespaceCapabilityMatches: 0, taskMatches: 0, totalTaskTerms: 0,
    stars: 0, ageMonths: 36, license: "NOASSERTION", hasReadme: false,
    testFileCount: 1, testConfigCount: 0, dependencyCount: 0, runtimeSupported: true, hasRelease: false
  });
  assert.equal(five.breakdown.testFiles, 5);
  assert.equal(five.breakdown.testConfigs, 0);
  const config = evaluateCandidateScore({
    exactCapabilityMatches: 0, namespaceCapabilityMatches: 0, taskMatches: 0, totalTaskTerms: 0,
    stars: 0, ageMonths: 36, license: "NOASSERTION", hasReadme: false,
    testFileCount: 0, testConfigCount: 1, dependencyCount: 0, runtimeSupported: true, hasRelease: false
  });
  assert.equal(config.breakdown.testFiles, 0);
  assert.equal(config.breakdown.testConfigs, 3);
  const both = evaluateCandidateScore({
    exactCapabilityMatches: 0, namespaceCapabilityMatches: 0, taskMatches: 0, totalTaskTerms: 0,
    stars: 0, ageMonths: 36, license: "NOASSERTION", hasReadme: false,
    testFileCount: 1, testConfigCount: 1, dependencyCount: 0, runtimeSupported: true, hasRelease: false
  });
  assert.equal((both.breakdown.testFiles ?? 0) + (both.breakdown.testConfigs ?? 0), 8);
  const many = evaluateCandidateScore({
    exactCapabilityMatches: 0, namespaceCapabilityMatches: 0, taskMatches: 0, totalTaskTerms: 0,
    stars: 0, ageMonths: 36, license: "NOASSERTION", hasReadme: false,
    testFileCount: 8, testConfigCount: 2, dependencyCount: 0, runtimeSupported: true, hasRelease: false
  });
  assert.equal((many.breakdown.testFiles ?? 0) + (many.breakdown.testConfigs ?? 0), 8);
  assert.equal(evaluateCandidateScore({
    exactCapabilityMatches: 0, namespaceCapabilityMatches: 0, taskMatches: 0, totalTaskTerms: 0,
    stars: 0, ageMonths: 36, license: "MIT", hasReadme: true,
    testFileCount: -4, testConfigCount: -2, dependencyCount: 0, runtimeSupported: true, hasRelease: true
  }).breakdown.testFiles, 0);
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
      tree: [
        {
          path: "skill.json",
          sha: createHash("sha1").update(`blob ${Buffer.from(JSON.stringify({
            id: "filesystem-skill",
            version: "1.0.0",
            name: "Filesystem Skill",
            description: "filesystem echo",
            source: { repository: name === "match" ? "owner/match" : "owner/weak", commit: (name === "match" ? "b" : "c").repeat(40) },
            license: name === "match" ? "MIT" : "NOASSERTION",
            capabilities: ["filesystem.write"],
            inputSchema: { type: "object" },
            outputSchema: { type: "object" },
            dependencies: [],
            runtime: { kind: "worker-operation", operation: "filesystem.write" },
            permissions: ["filesystem.write"]
          })).length}\0`).update(JSON.stringify({
            id: "filesystem-skill",
            version: "1.0.0",
            name: "Filesystem Skill",
            description: "filesystem echo",
            source: { repository: name === "match" ? "owner/match" : "owner/weak", commit: (name === "match" ? "b" : "c").repeat(40) },
            license: name === "match" ? "MIT" : "NOASSERTION",
            capabilities: ["filesystem.write"],
            inputSchema: { type: "object" },
            outputSchema: { type: "object" },
            dependencies: [],
            runtime: { kind: "worker-operation", operation: "filesystem.write" },
            permissions: ["filesystem.write"]
          })).digest("hex"),
          mode: "100644",
          type: "blob"
        },
        { path: "README.md", sha: "2".repeat(40), mode: "100644", type: "blob" },
        { path: "tests/example.test.js", sha: "3".repeat(40), mode: "100644", type: "blob" },
        { path: "package.json", sha: "4".repeat(40), mode: "100644", type: "blob" }
      ]
    });
    if (url.includes("/git/blobs/")) return Response.json({
      encoding: "base64",
      content: Buffer.from(JSON.stringify({
        id: "filesystem-skill",
        version: "1.0.0",
        name: "Filesystem Skill",
        description: "filesystem echo",
        source: { repository: name === "match" ? "owner/match" : "owner/weak", commit: (name === "match" ? "b" : "c").repeat(40) },
        license: name === "match" ? "MIT" : "NOASSERTION",
        capabilities: ["filesystem.write"],
        inputSchema: { type: "object" },
        outputSchema: { type: "object" },
        dependencies: [],
        runtime: { kind: "worker-operation", operation: "filesystem.write" },
        permissions: ["filesystem.write"]
      })).toString("base64"),
      size: 400
    });
    return Response.json([{ sha: (name === "match" ? "b" : "c").repeat(40), commit: { committer: { date: "2026-12-01T00:00:00Z" } } }]);
  };
  const candidates = await new GitHubSkillDiscovery(undefined, fetcher).search("filesystem echo", ["filesystem.write"]);
  assert.equal(candidates[0]?.repository, "owner/match");
  assert.equal(candidates[0]?.license, "MIT");
  assert.equal(candidates[0]?.commit, "b".repeat(40));
  assert.equal(candidates[0]?.latestRelease?.tag, "v1.0.0");
  assert.ok(candidates[0]!.evidence.some((item) => item.includes("Test-file paths")));
  assert.ok(candidates[0]!.score > candidates[1]!.score);
  assert.ok(calls.length >= 3);
  assert.ok(candidates[0]!.limitations.some((item) => item.includes("not been downloaded")));
});

test("rejects repositories whose capabilities are not verified by skill.json", async () => {
  const fetcher = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    if (url.includes("/search/repositories")) return Response.json({ items: [{
      full_name: "owner/keyword-only",
      html_url: "https://github.com/owner/keyword-only",
      description: "filesystem.write workflow and browser automation",
      stargazers_count: 5000,
      pushed_at: "2026-12-01T00:00:00Z",
      license: { spdx_id: "MIT" },
      topics: ["filesystem-write"]
    }] });
    if (url.includes("/commits?")) return Response.json([{
      sha: "5".repeat(40),
      commit: { committer: { date: "2026-12-01T00:00:00Z" } }
    }]);
    if (url.includes("/releases/latest")) return new Response("no release", { status: 404 });
    if (url.includes("/git/trees/")) return Response.json({
      truncated: false,
      sha: "6".repeat(40),
      tree: [{ path: "README.md", sha: "7".repeat(40), mode: "100644", type: "blob" }]
    });
    return new Response("not found", { status: 404 });
  };
  const candidates = await new GitHubSkillDiscovery(undefined, fetcher).search(
    "write a local file",
    ["filesystem.write"]
  );
  assert.deepEqual(candidates, []);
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
    let candidate: SkillProposal = { ...proposal, repository: "owner/revision-check", commit: "d".repeat(40) };
    candidate = { ...candidate, manifestDigest: digestManifest(manifest(candidate)) };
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

    let licenseCandidate: SkillProposal = { ...candidate, repository: "owner/license-check", commit: "f".repeat(40) };
    licenseCandidate = { ...licenseCandidate, manifestDigest: digestManifest(manifest(licenseCandidate)) };
    const licenseFiles = new Map([
      ["skill.json", Buffer.from(JSON.stringify(manifest(licenseCandidate)))],
      ["LICENSE", Buffer.from("GPL version 3")],
      ["README.md", Buffer.from("# License check")]
    ]);
    await assert.rejects(
      () => installAttempt(licenseCandidate, makeFetcher(licenseFiles)),
      /license file is missing or does not match/
    );

    let linkCandidate: SkillProposal = { ...candidate, repository: "owner/link-check", commit: "1".repeat(40) };
    linkCandidate = { ...linkCandidate, manifestDigest: digestManifest(manifest(linkCandidate)) };
    const linkFiles = new Map([
      ["skill.json", Buffer.from(JSON.stringify(manifest(linkCandidate)))],
      ["LICENSE", Buffer.from("MIT License\nPermission is hereby granted, free of charge.")]
    ]);
    const linkTree = makeFetcher(linkFiles, (entries) =>
      entries.map((entry) => entry.path === "LICENSE" ? { ...entry, mode: "120000" } : entry)
    );
    await assert.rejects(() => installAttempt(linkCandidate, linkTree), /symlink/);

    let dependencyCandidate: SkillProposal = {
      ...candidate,
      repository: "owner/dependency-check",
      commit: "2".repeat(40),
      dependencies: [{ name: "untrusted-package", version: "1.2.3" }]
    };
    const dependencyManifest = {
      ...manifest(dependencyCandidate),
      dependencies: dependencyCandidate.dependencies
    };
    dependencyCandidate = { ...dependencyCandidate, manifestDigest: digestManifest(dependencyManifest) };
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
  let v1Proposal: SkillProposal = { ...proposal, commit: "3".repeat(40), explanation: "Install first revision." };
  v1Proposal = { ...v1Proposal, manifestDigest: digestManifest(manifest(v1Proposal, "1.0.0")) };
  let v2Proposal: SkillProposal = { ...proposal, commit: "4".repeat(40), requestedAction: "skill.update", explanation: "Install second revision." };
  v2Proposal = { ...v2Proposal, manifestVersion: "2.0.0", manifestDigest: digestManifest(manifest(v2Proposal, "2.0.0")) };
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
    await assert.rejects(
      () => runtime.skills.lifecycle.update(
        "safe-skill", "1.0.0", "safe-skill", "2.0.0",
        updateApproval.id, v2Proposal, updateApproval.digest
      ),
      /not approved|consumed/
    );
    const enable = await runtime.skills.lifecycle.requestEnableApproval("safe-skill", "2.0.0", "Enable second revision.");
    await runtime.skills.registry.decideApproval(enable.id, "approved", "human", enable.digest);
    await runtime.skills.lifecycle.enable("safe-skill", "2.0.0", enable.id, enable.digest);
    await runtime.session.startTask("old-registration-task");
    runtime.capabilities.grant({ taskId: "old-registration-task", agentId: "agent", capability: "skills.echo", grantedBy: "policy" });
    await assert.rejects(
      () => runtime.skills.lifecycle.invoke({
        skillId: "safe-skill", version: "1.0.0", taskId: "old-registration-task", agentId: "agent",
        actorId: "human", operation: "echo", input: { value: "old" }
      }),
      /disabled|Only enabled/
    );

    await assert.rejects(
      () => runtime.skills.lifecycle.requestRollbackApproval("safe-skill", "1.0.0", "2.0.0", "Reject rollback from a non-active version."),
      /currently enabled/
    );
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

test("rejects capability-changing updates and failed updates preserve the active version", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-update-change-"));
  const runtime = createWorkerRuntime({
    workspaceRoot: join(root, "workspaces"),
    skillRoot: join(root, "skills"),
    skillFetcher: makeFetcher()
  });
  try {
    const v1: SkillProposal = { ...proposal, commit };
    const v1Digest = digestManifest(manifest(v1, "1.0.0"));
    const v1Proposal = { ...v1, manifestDigest: v1Digest };
    const install = await runtime.skills.registry.requestApproval(v1Proposal);
    await runtime.skills.registry.decideApproval(install.id, "approved", "human", install.digest);
    await runtime.skills.acquisition.install(install.id, v1Proposal, install.digest);
    const enable = await runtime.skills.lifecycle.requestEnableApproval("safe-skill", "1.0.0", "Enable the active version.");
    await runtime.skills.registry.decideApproval(enable.id, "approved", "human", enable.digest);
    await runtime.skills.lifecycle.enable("safe-skill", "1.0.0", enable.id, enable.digest);

    const changedProposal: SkillProposal = {
      ...proposal,
      skillId: "safe-skill",
      manifestVersion: "2.0.0",
      commit: "8".repeat(40),
      requestedAction: "skill.update",
      capabilities: ["skills.admin"],
      permissions: ["skills.admin"],
      manifestDigest: digestManifest(manifest({ ...proposal, capabilities: ["skills.admin"], permissions: ["skills.admin"] }, "2.0.0", "echo", "skills.admin"))
    };
    const updateApproval = await runtime.skills.registry.requestApproval(changedProposal);
    await runtime.skills.registry.decideApproval(updateApproval.id, "approved", "human", updateApproval.digest);
    await assert.rejects(
      () => runtime.skills.lifecycle.update(
        "safe-skill", "1.0.0", "safe-skill", "2.0.0",
        updateApproval.id, changedProposal, updateApproval.digest
      ),
      /capability changes|permission changes/
    );
    const active = await runtime.skills.registry.read();
    assert.equal(active.installations.find((item) => item.manifest.version === "1.0.0")?.state, "enabled");
  } finally {
    await runtime.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("restores the previous version tool registration when update acquisition fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-update-restore-"));
  const runtime = createWorkerRuntime({
    workspaceRoot: join(root, "workspaces"),
    skillRoot: join(root, "skills"),
    skillFetcher: makeFetcher()
  });
  try {
    const installApproval = await runtime.skills.registry.requestApproval(proposal);
    await runtime.skills.registry.decideApproval(installApproval.id, "approved", "human", installApproval.digest);
    await runtime.skills.acquisition.install(installApproval.id, proposal, installApproval.digest);

    const enableApproval = await runtime.skills.lifecycle.requestEnableApproval("safe-skill", "1.0.0", "Enable the existing version.");
    await runtime.skills.registry.decideApproval(enableApproval.id, "approved", "human", enableApproval.digest);
    await runtime.skills.lifecycle.enable("safe-skill", "1.0.0", enableApproval.id, enableApproval.digest);

    const nextProposal: SkillProposal = {
      ...proposal,
      manifestVersion: "2.0.0",
      commit: "7".repeat(40),
      requestedAction: "skill.update"
    };
    nextProposal.manifestDigest = digestManifest(manifest(nextProposal, "2.0.0"));
    const updateApproval = await runtime.skills.registry.requestApproval(nextProposal);
    await runtime.skills.registry.decideApproval(updateApproval.id, "approved", "human", updateApproval.digest);

    await assert.rejects(() => runtime.skills.lifecycle.update(
      "safe-skill", "1.0.0", "safe-skill", "2.0.0",
      updateApproval.id, nextProposal, updateApproval.digest
    ));

    const active = await runtime.skills.registry.read();
    assert.equal(active.installations.find((item) => item.manifest.version === "1.0.0")?.state, "enabled");

    await runtime.session.startTask("update-recovery-task");
    runtime.capabilities.grant({
      taskId: "update-recovery-task", agentId: "agent", capability: "skills.echo", grantedBy: "policy"
    });
    const result = await runtime.skills.lifecycle.invoke({
      skillId: "safe-skill", version: "1.0.0", taskId: "update-recovery-task",
      agentId: "agent", actorId: "human", operation: "echo", input: { value: "restored" }
    });
    assert.deepEqual(result, {
      skillId: "safe-skill", version: "1.0.0", operation: "echo", result: { value: "restored" }
    });
  } finally {
    await runtime.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("strictly binds update approvals to skill.update and exact target fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "skills-update-approval-"));
  const runtime = createWorkerRuntime({ workspaceRoot: join(root, "workspaces"), skillRoot: join(root, "skills"), skillFetcher: makeFetcher() });
  try {
    let v1: SkillProposal = { ...proposal, commit };
    v1.manifestDigest = digestManifest(manifest(v1, "1.0.0"));
    const installApproval = await runtime.skills.registry.requestApproval(v1);
    await runtime.skills.registry.decideApproval(installApproval.id, "approved", "human", installApproval.digest);
    await runtime.skills.acquisition.install(installApproval.id, v1, installApproval.digest);

    await assert.rejects(
      () => runtime.skills.lifecycle.update("safe-skill", "1.0.0", "safe-skill", "1.0.0", installApproval.id, v1, installApproval.digest),
      /Install approvals cannot authorize|already consumed|not approved/
    );

    const wrongSkill = { ...v1, manifestVersion: "2.0.0", requestedAction: "skill.update" as const, skillId: "other-skill", commit: "b".repeat(40) };
    wrongSkill.manifestDigest = digestManifest(manifest({ ...proposal, ...wrongSkill }, "2.0.0"));
    const wrongApproval = await runtime.skills.registry.requestApproval(wrongSkill);
    await runtime.skills.registry.decideApproval(wrongApproval.id, "approved", "human", wrongApproval.digest);
    await assert.rejects(
      () => runtime.skills.lifecycle.update("safe-skill", "1.0.0", "safe-skill", "2.0.0", wrongApproval.id, wrongSkill, wrongApproval.digest),
      /different skill ID/
    );

    const wrongCommit = { ...v1, manifestVersion: "2.0.0", requestedAction: "skill.update" as const, commit: "c".repeat(40) };
    wrongCommit.manifestDigest = digestManifest(manifest(wrongCommit, "2.0.0"));
    const commitApproval = await runtime.skills.registry.requestApproval(wrongCommit);
    await runtime.skills.registry.decideApproval(commitApproval.id, "approved", "human", commitApproval.digest);
    await assert.rejects(
      () => runtime.skills.lifecycle.update("safe-skill", "1.0.0", "safe-skill", "2.0.0", commitApproval.id, wrongCommit, "0".repeat(64)),
      /digest mismatch/
    );

    const wrongManifest = { ...v1, manifestVersion: "2.0.0", requestedAction: "skill.update" as const, commit: "1".repeat(40), manifestDigest: "1".repeat(64) };
    const wrongManifestApproval = await runtime.skills.registry.requestApproval(wrongManifest);
    await runtime.skills.registry.decideApproval(wrongManifestApproval.id, "approved", "human", wrongManifestApproval.digest);
    await assert.rejects(
      () => runtime.skills.lifecycle.update("safe-skill", "1.0.0", "safe-skill", "2.0.0", wrongManifestApproval.id, wrongManifest, wrongManifestApproval.digest),
      /Manifest digest|digest mismatch|manifest/
    );

    const rejected = { ...v1, manifestVersion: "2.0.0", requestedAction: "skill.update" as const, commit: "d".repeat(40) };
    rejected.manifestDigest = digestManifest(manifest(rejected, "2.0.0"));
    const rejectedApproval = await runtime.skills.registry.requestApproval(rejected);
    await runtime.skills.registry.decideApproval(rejectedApproval.id, "rejected", "human", rejectedApproval.digest);
    await assert.rejects(
      () => runtime.skills.lifecycle.update("safe-skill", "1.0.0", "safe-skill", "2.0.0", rejectedApproval.id, rejected, rejectedApproval.digest),
      /not approved|rejected/
    );

    const cancelled = { ...v1, manifestVersion: "2.0.0", requestedAction: "skill.update" as const, commit: "e".repeat(40) };
    cancelled.manifestDigest = digestManifest(manifest(cancelled, "2.0.0"));
    const cancelledApproval = await runtime.skills.registry.requestApproval(cancelled);
    await runtime.skills.registry.decideApproval(cancelledApproval.id, "approved", "human", cancelledApproval.digest);
    await runtime.skills.registry.cancelApproval(cancelledApproval.id, "human");
    await assert.rejects(
      () => runtime.skills.lifecycle.update("safe-skill", "1.0.0", "safe-skill", "2.0.0", cancelledApproval.id, cancelled, cancelledApproval.digest),
      /not approved|rejected/
    );

    const expired = { ...v1, manifestVersion: "2.0.0", requestedAction: "skill.update" as const, commit: "f".repeat(40) };
    expired.manifestDigest = digestManifest(manifest(expired, "2.0.0"));
    const expiredApproval = await runtime.skills.registry.requestApproval(expired, 1_000, new Date("2026-01-01T00:00:00Z"));
    await runtime.skills.registry.decideApproval(expiredApproval.id, "approved", "human", expiredApproval.digest, new Date("2026-01-01T00:00:00Z"));
    await assert.rejects(
      () => runtime.skills.lifecycle.update("safe-skill", "1.0.0", "safe-skill", "2.0.0", expiredApproval.id, expired, expiredApproval.digest),
      /expired|not approved/
    );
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
    assert.ok(audit.some((item) => item.toolId === "skill.safe-skill@1.0.0.invoke" && item.outcome === "executed"));

    await assert.rejects(
      () => activeRuntime.skills.lifecycle.disable("safe-skill", "1.0.0"),
      /requires an explicit approval/
    );
    const disableApproval = await activeRuntime.skills.lifecycle.requestDisableApproval("safe-skill", "1.0.0", "Disable this reviewed skill.");
    await activeRuntime.skills.registry.decideApproval(disableApproval.id, "approved", "human", disableApproval.digest);
    await assert.rejects(
      () => activeRuntime.skills.lifecycle.disableApproved("safe-skill", "1.0.0", disableApproval.id, "f".repeat(64)),
      /matching explicit disable approval/
    );
    await activeRuntime.skills.lifecycle.disableApproved("safe-skill", "1.0.0", disableApproval.id, disableApproval.digest);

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
  let fileProposal: SkillProposal = {
    ...proposal,
    repository: "owner/reader-skill",
    capabilities: ["filesystem.read"],
    permissions: ["filesystem.read"]
  };
  fileProposal = { ...fileProposal, manifestDigest: digestManifest(manifest(fileProposal, "1.0.0", "filesystem.read", "filesystem.read")) };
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
