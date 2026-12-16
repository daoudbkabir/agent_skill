import { z } from "zod";
import { createHash } from "node:crypto";
import type { FileSkillRegistry } from "./registry.js";
import { canonicalJson } from "./registry.js";
import { SkillManifestSchema, SkillProposalSchema, type SkillManifest, type SkillProposal } from "./types.js";

const SearchResponseSchema = z.object({
  items: z.array(z.object({
    full_name: z.string(),
    html_url: z.string().url(),
    description: z.string().nullable().optional(),
    stargazers_count: z.number().int().nonnegative(),
    pushed_at: z.string().datetime().nullable().optional(),
    license: z.object({ spdx_id: z.string().nullable() }).nullable().optional(),
    topics: z.array(z.string()).optional()
  }).passthrough())
});
const CommitResponseSchema = z.array(z.object({
  sha: z.string().regex(/^[a-f0-9]{40}$/),
  commit: z.object({ committer: z.object({ date: z.string().datetime() }).nullable().optional() }).passthrough()
}).passthrough());
const TreeResponseSchema = z.object({
  truncated: z.boolean(),
  tree: z.array(z.object({ path: z.string() }).passthrough())
}).passthrough();
const ReleaseSchema = z.object({
  tag_name: z.string(),
  published_at: z.string().datetime().nullable()
}).passthrough();

const ACCEPTED_LICENSES = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "0BSD", "Unlicense", "CC0-1.0"]);

export function normalizeCapabilityIdentifier(capability: string): string {
  return capability.trim().toLowerCase().replace(/[._-]+/g, ".");
}

export type CapabilityMatch = "exact" | "namespace" | "none";

export function matchCapability(declared: string, requested: string): CapabilityMatch {
  const actual = normalizeCapabilityIdentifier(declared);
  const wanted = normalizeCapabilityIdentifier(requested);
  if (!actual || !wanted) return "none";
  if (actual === wanted) return "exact";
  if (wanted.length < actual.length &&
      actual.startsWith(`${wanted}.`)) return "namespace";
  return "none";
}

export interface CandidateScoreInput {
  exactCapabilityMatches: number;
  namespaceCapabilityMatches: number;
  taskMatches: number;
  totalTaskTerms: number;
  stars: number;
  ageMonths: number;
  license: string;
  hasReadme: boolean;
  testFileCount: number;
  testConfigCount: number;
  dependencyCount: number;
  runtimeSupported: boolean;
  hasRelease: boolean;
}

export function evaluateCandidateScore(input: CandidateScoreInput): { score: number; breakdown: Record<string, number> } {
  const breakdown: Record<string, number> = {
    exactCapabilities: input.exactCapabilityMatches * 30,
    namespaceCapabilities: input.namespaceCapabilityMatches * 12,
    taskCompatibility: input.taskMatches * 2,
    maintenance: input.ageMonths <= 6 ? 15 : input.ageMonths <= 12 ? 11 : input.ageMonths <= 24 ? 6 : 0,
    stars: Math.min(2, Math.log10(input.stars + 1)),
    license: ACCEPTED_LICENSES.has(input.license) ? 15 : 0,
    documentation: input.hasReadme ? 10 : 0,
    testFiles: input.testFileCount > 0 ? 5 : 0,
    testConfigs: input.testConfigCount > 0 ? 3 : 0,
    dependencies: input.dependencyCount === 0 ? 5 : Math.max(0, 5 - input.dependencyCount),
    runtime: input.runtimeSupported ? 5 : 0,
    missingTestPenalty: input.testFileCount > 0 && input.testConfigCount > 0 ? 0 : -4,
    missingDocumentationPenalty: input.hasReadme ? 0 : -8,
    missingReleasePenalty: input.hasRelease ? 0 : -3,
    unsupportedRuntimePenalty: input.runtimeSupported ? 0 : -30,
    incompatibilityPenalty: ACCEPTED_LICENSES.has(input.license) ? 0 : -20
  };
  const raw = Object.values(breakdown).reduce((sum, value) => sum + value, 0);
  return { score: Math.max(0, Math.min(100, Math.round(raw))), breakdown };
}

export interface CapabilityGapReport {
  missing: string[];
  available: string[];
  requested: string[];
}

export function detectCapabilityGaps(
  requestedInput: string[],
  installed: Array<{ capabilities: string[]; state: string }>,
  registeredCapabilities: string[]
): CapabilityGapReport {
  const requested = [...new Set(requestedInput)];
  const installedCapabilities = installed
    .filter((skill) => skill.state === "enabled")
    .flatMap((skill) => skill.capabilities);
  const availableSet = new Set([...installedCapabilities, ...registeredCapabilities]);
  return {
    requested,
    available: requested.filter((capability) => availableSet.has(capability)),
    missing: requested.filter((capability) => !availableSet.has(capability))
  };
}

export interface SkillCandidate {
  skillId: string;
  manifestVersion: string;
  repository: string;
  url: string;
  commit: string;
  license: string;
  capabilities: string[];
  dependencies: Array<{ name: string; version: string }>;
  permissions: string[];
  latestRelease: { tag: string; publishedAt: string | null } | null;
  score: number;
  evidence: string[];
  securityFindings: string[];
  limitations: string[];
  manifestVerified: true;
  manifestDigest: string;
}

export class GitHubSkillDiscovery {
  constructor(
    private readonly token: string | undefined = process.env.GITHUB_TOKEN,
    private readonly fetcher: typeof fetch = fetch,
    private readonly registry?: FileSkillRegistry
  ) {}

  async search(task: string, requestedCapabilities: string[], limit = 10): Promise<SkillCandidate[]> {
    const text = task.trim();
    if (!text || text.length > 500) throw new Error("A task description of 1-500 characters is required.");
    if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw new Error("Candidate limit must be between 1 and 25.");
    const terms = [...new Set([...text.toLowerCase().matchAll(/[a-z0-9][a-z0-9._-]{2,}/g)].map((match) => match[0]))].slice(0, 8);
    const query = encodeURIComponent(`${terms.join(" ")} skill in:name,description,readme`);
    const search = await this.request(`https://api.github.com/search/repositories?q=${query}&sort=updated&order=desc&per_page=${limit}`);
    const parsed = SearchResponseSchema.parse(await search.json());
    const candidates = await Promise.all(parsed.items.map(async (repository) => {
      const base = `https://api.github.com/repos/${repository.full_name}`;
      const [commitResponse, releaseResponse] = await Promise.all([
        this.request(`${base}/commits?per_page=1`),
        this.optionalRequest(`${base}/releases/latest`)
      ]);
      const commits = CommitResponseSchema.parse(await commitResponse.json());
      const commit = commits[0];
      if (!commit) return null;
      const treeResponse = await this.request(`${base}/git/trees/${commit.sha}?recursive=1`);
      const tree = TreeResponseSchema.parse(await treeResponse.json());
      const paths = tree.tree.map(({ path }) => path.toLowerCase());
      if (tree.truncated) return null;
      const manifestEntry = tree.tree.find(({ path }) => path === "skill.json");
      if (!manifestEntry) return null;
      let manifest: SkillManifest;
      try {
        const manifestBlobSha = (manifestEntry as { sha?: string }).sha;
        if (!manifestBlobSha || !/^[a-f0-9]{40}$/.test(manifestBlobSha)) return null;
        const blobResponse = await this.request(`${base}/git/blobs/${manifestBlobSha}`);
        const blob = z.object({ encoding: z.literal("base64"), content: z.string(), size: z.number().int().nonnegative().optional() }).passthrough().parse(await blobResponse.json());
        const manifestBuffer = Buffer.from(blob.content.replace(/\s/g, ""), "base64");
        if (createHash("sha1").update(`blob ${manifestBuffer.byteLength}\0`).update(manifestBuffer).digest("hex") !== manifestBlobSha) return null;
        manifest = SkillManifestSchema.parse(JSON.parse(manifestBuffer.toString("utf8")));
      } catch {
        return null;
      }
      if (manifest.source.repository !== repository.full_name ||
          manifest.source.commit !== commit.sha ||
          manifest.license !== (repository.license?.spdx_id ?? "NOASSERTION")) {
        return null;
      }
      const releaseData = releaseResponse ? ReleaseSchema.parse(await releaseResponse.json()) : null;
      const license = repository.license?.spdx_id ?? "NOASSERTION";
      const description = repository.description ?? "";
      const capabilityMatches = requestedCapabilities.map((requested) =>
        manifest.capabilities.map((declared) => ({ requested, declared, match: matchCapability(declared, requested) }))
      ).flat();
      const exactCapabilityMatches = capabilityMatches.filter((item) => item.match === "exact").length;
      const namespaceCapabilityMatches = capabilityMatches.filter((item) => item.match === "namespace").length;
      if (!exactCapabilityMatches && !namespaceCapabilityMatches) return null;
      const taskText = `${repository.full_name} ${description} ${(repository.topics ?? []).join(" ")}`.toLowerCase();
      const taskMatches = [...new Set(terms)].filter((term) => term.length >= 3 && taskText.includes(term)).length;
      const pushed = repository.pushed_at ? Date.parse(repository.pushed_at) : NaN;
      const ageMonths = Number.isFinite(pushed) ? Math.max(0, (Date.now() - pushed) / (30 * 24 * 60 * 60 * 1000)) : Infinity;
      const readmePaths = paths.filter((path) => /(^|\/)readme(?:\.|$)/.test(path));
      const testPaths = paths.filter((path) => /(^|\/)(test|tests|spec|specs)(\/|$)|\.(test|spec)\./.test(path));
      const testConfigPaths = paths.filter((path) => /(vitest|jest|mocha|pytest|playwright|karma|ava|cypress)\.(?:config\.[a-z]+|json|toml|ini)$|(^|\/)(jest|vitest)\.(?:config\.[a-z]+|json)$/.test(path));
      const dependencyPaths = paths.filter((path) => /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|package\.json|requirements\.txt|pyproject\.toml|go\.mod|cargo\.toml|pom\.xml|gemfile)$/.test(path));
      const manifestRuntime = manifest.runtime.operation;
      const runtimeSupported = ["echo", "filesystem.read", "filesystem.write", "filesystem.list", "browser.navigate", "browser.inspect", "browser.screenshot", "browser.form", "browser.download"].includes(manifestRuntime);
      const evaluated = evaluateCandidateScore({
        exactCapabilityMatches,
        namespaceCapabilityMatches,
        taskMatches,
        totalTaskTerms: terms.length,
        stars: repository.stargazers_count,
        ageMonths,
        license: manifest.license,
        hasReadme: readmePaths.length > 0,
        testFileCount: testPaths.length,
        testConfigCount: testConfigPaths.length,
        dependencyCount: manifest.dependencies.length,
        runtimeSupported,
        hasRelease: releaseData !== null
      });
      const evidence = [
        `Explainable score components: ${Object.entries(evaluated.breakdown).map(([name, value]) => `${name}=${value}`).join(", ")}.`,
        `Verified manifest declares ${exactCapabilityMatches} exact and ${namespaceCapabilityMatches} namespace capability matches.`,
        `Task metadata matched ${taskMatches} of ${terms.length} extracted task terms.`,
        `${repository.stargazers_count} stars (supporting signal only).`,
        Number.isFinite(pushed) ? `Last repository push: ${repository.pushed_at}.` : "Repository push date unavailable.",
        `Pinned latest commit: ${commit.sha}.`,
        releaseData ? `Latest release: ${releaseData.tag_name} (${releaseData.published_at ?? "date unavailable"}).` : "No latest release is published.",
        readmePaths.length ? `README/documentation paths present: ${readmePaths.join(", ")}.` : "No README path was found.",
        testPaths.length ? `Test-file paths detected: ${testPaths.slice(0, 10).join(", ")}.` : "No test-file paths were found.",
        testConfigPaths.length ? `Test configuration detected: ${testConfigPaths.join(", ")}.` : "No test configuration was found.",
        dependencyPaths.length ? `Dependency metadata detected: ${dependencyPaths.join(", ")}.` : "No dependency metadata was found.",
        `Manifest runtime '${manifestRuntime}' is ${runtimeSupported ? "supported" : "unsupported"} by the controlled worker allowlist.`
      ];
      const limitations = [
        "Repository source has not been downloaded or scanned; approval is required before acquisition.",
        "Capability declarations are verified only from skill.json metadata, not from repository behavior.",
        "Public vulnerability history is not available from unauthenticated repository search; file presence is not proof of test coverage.",
        ...(tree.truncated ? ["GitHub truncated the repository file listing; file-based evidence is incomplete."] : []),
        ...(!runtimeSupported ? ["Manifest runtime operation is outside the controlled worker allowlist."] : [])
      ];
      const securityFindings = ["Source-level security scan is pending approval and acquisition."];
      let score = evaluated.score;
      score = Math.max(0, Math.min(100, Math.round(score)));
      if (!ACCEPTED_LICENSES.has(manifest.license)) limitations.push(`License '${manifest.license}' is not in the default permissive-license allowlist.`);
      if (!description.trim()) limitations.push("Repository has no description.");
      score = Math.round(score * 100) / 100;
      const candidate = {
        skillId: manifest.id,
        manifestVersion: manifest.version,
        repository: repository.full_name,
        url: repository.html_url,
        commit: commit.sha,
        license: manifest.license,
        capabilities: [...new Set(manifest.capabilities.filter((declared) =>
          requestedCapabilities.some((requested) => matchCapability(declared, requested) !== "none")
        ))],
        dependencies: manifest.dependencies,
        permissions: manifest.permissions,
        manifestVerified: true as const,
        manifestDigest: createHash("sha256").update(canonicalJson(manifest)).digest("hex"),
        latestRelease: releaseData ? { tag: releaseData.tag_name, publishedAt: releaseData.published_at } : null,
        score,
        evidence,
        securityFindings,
        limitations
      };
      await this.registry?.recordDiscovery(candidate.repository, candidate.commit, [...evidence, ...limitations]);
      return candidate;
    }));
    return candidates.filter((candidate): candidate is SkillCandidate => candidate !== null)
      .sort((left, right) => right.score - left.score || left.repository.localeCompare(right.repository));
  }

  proposal(candidate: SkillCandidate, explanation: string): SkillProposal {
    return SkillProposalSchema.parse({
      skillId: candidate.skillId,
      manifestVersion: candidate.manifestVersion,
      repository: candidate.repository,
      commit: candidate.commit,
      license: candidate.license,
      manifestDigest: candidate.manifestDigest,
      requestedAction: "skill.install",
      capabilities: candidate.capabilities,
      dependencies: candidate.dependencies,
      permissions: candidate.permissions,
      explanation,
      securityFindings: candidate.securityFindings,
      limitations: candidate.limitations
    });
  }

  private async request(url: string): Promise<Response> {
    const response = await this.fetcher(url, this.requestOptions());
    if (!response.ok) throw new Error(`GitHub API request failed with status ${response.status}.`);
    return response;
  }

  private async optionalRequest(url: string): Promise<Response | null> {
    const response = await this.fetcher(url, this.requestOptions());
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub API request failed with status ${response.status}.`);
    return response;
  }

  private requestOptions(): RequestInit {
    return {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "agent-skill-discovery",
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {})
      },
      signal: AbortSignal.timeout(15_000)
    };
  }
}
