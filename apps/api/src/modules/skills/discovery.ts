import { z } from "zod";
import type { FileSkillRegistry } from "./registry.js";
import { SkillProposalSchema, type SkillProposal } from "./types.js";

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
  repository: string;
  url: string;
  commit: string;
  license: string;
  capabilities: string[];
  dependencies: [];
  permissions: string[];
  latestRelease: { tag: string; publishedAt: string | null } | null;
  score: number;
  evidence: string[];
  securityFindings: string[];
  limitations: string[];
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
      const releaseData = releaseResponse ? ReleaseSchema.parse(await releaseResponse.json()) : null;
      const license = repository.license?.spdx_id ?? "NOASSERTION";
      const description = repository.description ?? "";
      const searchable = `${repository.full_name} ${description} ${(repository.topics ?? []).join(" ")}`.toLowerCase();
      const fitTerms = [...terms, ...requestedCapabilities.flatMap((capability) => capability.split(/[._-]/))];
      const matches = [...new Set(fitTerms)].filter((term) => term.length >= 3 && searchable.includes(term));
      const pushed = repository.pushed_at ? Date.parse(repository.pushed_at) : NaN;
      const ageMonths = Number.isFinite(pushed) ? Math.max(0, (Date.now() - pushed) / (30 * 24 * 60 * 60 * 1000)) : Infinity;
      const evidence = [
        `${matches.length} task/capability terms matched repository metadata.`,
        `${repository.stargazers_count} stars (supporting signal only).`,
        Number.isFinite(pushed) ? `Last repository push: ${repository.pushed_at}.` : "Repository push date unavailable.",
        `Pinned latest commit: ${commit.sha}.`,
        releaseData ? `Latest release: ${releaseData.tag_name} (${releaseData.published_at ?? "date unavailable"}).` : "No latest release is published.",
        paths.some((path) => /(^|\/)readme(?:\.|$)/.test(path)) ? "README file is present." : "README file not found.",
        paths.some((path) => /(^|\/)(test|tests|spec|specs)(\/|$)|\.(test|spec)\./.test(path)) ? "Test-related files are present." : "No test-related files found in the repository tree.",
        `Dependency/installation metadata files detected: ${paths.filter((path) => /(^|\/)(package\.json|requirements\.txt|pyproject\.toml|go\.mod|cargo\.toml|pom\.xml|gemfile)$/.test(path)).length}.`
      ];
      const limitations = [
        "Repository source has not been downloaded or scanned; approval is required before acquisition.",
        "Capabilities, dependency versions, runtime requirements, and permissions must match skill.json after approval.",
        "Public vulnerability history is not available from unauthenticated repository search; file presence is not proof of test coverage.",
        ...(tree.truncated ? ["GitHub truncated the repository file listing; file-based evidence is incomplete."] : [])
      ];
      const securityFindings = ["Source-level security scan is pending approval and acquisition."];
      let score = Math.min(45, matches.length * 9) +
        Math.min(15, Math.log10(repository.stargazers_count + 1) * 5) +
        (ageMonths <= 6 ? 15 : ageMonths <= 12 ? 8 : ageMonths <= 24 ? 3 : 0) +
        (ACCEPTED_LICENSES.has(license) ? 15 : 0) +
        (releaseData && releaseData.published_at && Date.now() - Date.parse(releaseData.published_at) < 365 * 24 * 60 * 60 * 1000 ? 5 : 0);
      if (!ACCEPTED_LICENSES.has(license)) limitations.push(`License '${license}' is not in the default permissive-license allowlist.`);
      if (!description.trim()) limitations.push("Repository has no description.");
      score = Math.round(score * 100) / 100;
      const candidate = {
        repository: repository.full_name,
        url: repository.html_url,
        commit: commit.sha,
        license,
        capabilities: [...new Set(requestedCapabilities.filter((capability) => searchable.includes(capability.toLowerCase())))],
        dependencies: [] as [],
        permissions: [] as string[],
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
      repository: candidate.repository,
      commit: candidate.commit,
      license: candidate.license,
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
