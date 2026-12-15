import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, realpath, rm, lstat } from "node:fs/promises";
import { dirname, posix, resolve, sep } from "node:path";
import { z } from "zod";
import { canonicalJson, FileSkillRegistry } from "./registry.js";
import { validateJsonSchemaDefinition } from "./schema-validation.js";
import { SkillManifestSchema, type SkillInstallation, type SkillManifest, type SkillProposal, type SkillState } from "./types.js";

interface GitTreeEntry { path: string; mode: string; type: string; sha: string; size?: number | undefined; }
interface GitHubFetcher {
  (url: string, init?: RequestInit): Promise<Response>;
}

const PERMISSIVE_LICENSES = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "0BSD", "Unlicense", "CC0-1.0"]);
const ALLOWED_FILES = /^(skill\.json|readme(?:\.[a-z0-9]+)?|license(?:\.[a-z0-9]+)?|copying(?:\.[a-z0-9]+)?|package\.json|package-lock\.json|index\.(?:js|cjs|mjs|ts)|[^/]+\.(?:json|md|txt|ya?ml|toml))$/i;
const SUSPICIOUS_PATTERNS: Array<[RegExp, string]> = [
  [/\beval\s*\(|new\s+Function\s*\(/, "Dynamic code evaluation is present."],
  [/\bchild_process\b|\bexecSync\s*\(|\bspawnSync\s*\(/, "Process execution APIs are present."],
  [/\brequire\s*\(\s*["'](?:child_process|fs|fs\/promises|net|tls|dgram|dns|http|https|process)["']/, "Privileged or network-capable host modules are present."],
  [/\b(?:fetch|XMLHttpRequest|WebSocket)\s*\(/, "Direct network access code is present."],
  [/\b(?:process\.env|process\.exit|process\.binding|Deno\.|Bun\.|os\.(?:homedir|hostname|networkInterfaces))/i, "Host process or environment access is present."],
  [/\b(?:import\s*\(|vm\.(?:run|compile)|worker_threads)\b/, "Dynamic loading or host worker APIs are present."],
  [/\bpreinstall\b|\bpostinstall\b|\binstall\s*:/, "A package installation hook is present."],
  [/\bcurl\s+|wget\s+|https?:\/\/[^"'`\s]+/i, "External download or network endpoint patterns are present."]
];

export class SkillAcquisitionService {
  private readonly root: string;
  private readonly token: string | undefined;

  constructor(
    private readonly registry: FileSkillRegistry,
    rootDir: string,
    token: string | undefined = process.env.GITHUB_TOKEN,
    private readonly fetcher: GitHubFetcher = fetch
  ) {
    if (!rootDir.trim()) throw new Error("A dedicated skill installation root is required.");
    this.root = resolve(rootDir);
    this.token = token;
  }

  async install(approvalId: string, proposal: SkillProposal, expectedDigest: string, signal?: AbortSignal): Promise<SkillInstallation> {
    if (!["skill.install", "skill.update"].includes(proposal.requestedAction)) {
      throw new Error("This proposal is not an install or update action.");
    }
    const storedApproval = (await this.registry.read()).approvals.find((item) => item.id === approvalId);
    if (!storedApproval || storedApproval.digest !== expectedDigest) {
      throw new Error("Installation proposal digest does not match the recorded approval.");
    }
    const approval = await this.registry.consumeApproval(approvalId, proposal);
    if (approval.digest !== expectedDigest) throw new Error("Installation proposal digest does not match the consumed approval.");
    const activityId = randomUUID();
    await this.setActivity(activityId, proposal, "downloading", null);
    let destination: string | undefined;
    try {
      const { entries, contents } = await this.fetchTree(proposal, signal);
      await this.setActivity(activityId, proposal, "validating", null);
      const manifestFile = contents.get("skill.json");
      if (!manifestFile) throw new Error("Approved repository does not contain skill.json.");
      const manifest = SkillManifestSchema.parse(JSON.parse(manifestFile.toString("utf8")));
      this.validateManifest(manifest, proposal);
      if (createHash("sha256").update(canonicalJson(manifest)).digest("hex") !== proposal.manifestDigest) {
        throw new Error("Manifest digest does not match the approved proposal.");
      }
      this.validateContent(entries, contents, manifest);
      const treeDigest = createHash("sha256")
        .update(entries.map((entry) => `${entry.path}\0${entry.sha}\0${createHash("sha256").update(contents.get(entry.path)!).digest("hex")}`).sort().join("\n"))
        .digest("hex");
      const document = await this.registry.read();
      destination = await this.installFiles(manifest, contents);
      const installation: SkillInstallation = {
        manifest,
        state: "installed",
        validationStatus: "valid",
        installedAt: new Date().toISOString(),
        provenance: { proposalDigest: approval.digest, treeDigest, files: entries.length }
      };
      await this.registry.update((doc) => {
        const duplicate = doc.installations.some(({ manifest: existing, state }) =>
          existing.id === manifest.id && existing.version === manifest.version && state !== "removed"
        );
        if (duplicate) throw new Error("This skill ID and version are already installed.");
        const conflicts = doc.installations.filter(({ manifest: existing, state }) =>
          state !== "removed" && existing.dependencies.some((dependency) =>
            manifest.dependencies.some((candidate) => candidate.name === dependency.name && candidate.version !== dependency.version)
          )
        );
        if (conflicts.length) throw new Error("Skill dependencies conflict with installed skill versions.");
        doc.installations.push(installation);
        const activity = doc.activities.find((item) => item.id === activityId);
        if (activity) { activity.state = "installed"; activity.updatedAt = new Date().toISOString(); }
      });
      return installation;
    } catch (error) {
      if (destination) await rm(destination, { recursive: true, force: true });
      await this.setActivity(activityId, proposal, "failed", error instanceof Error ? error.message : "Acquisition failed.");
      throw error;
    }
  }

  private validateManifest(manifest: SkillManifest, proposal: SkillProposal): void {
    validateJsonSchemaDefinition(manifest.inputSchema, "inputSchema");
    validateJsonSchemaDefinition(manifest.outputSchema, "outputSchema");
    if (manifest.id !== proposal.skillId || manifest.version !== proposal.manifestVersion) {
      throw new Error("Skill manifest ID or version does not match the approved proposal.");
    }
    if (manifest.source.repository !== proposal.repository || manifest.source.commit !== proposal.commit) {
      throw new Error("Skill manifest source does not match the approved repository and pinned commit.");
    }
    if (manifest.license !== proposal.license || !PERMISSIVE_LICENSES.has(manifest.license)) {
      throw new Error("Skill license does not match the approved proposal or is not in the supported license allowlist.");
    }
    if (canonicalJson(manifest.capabilities) !== canonicalJson(proposal.capabilities) ||
        canonicalJson(manifest.dependencies) !== canonicalJson(proposal.dependencies) ||
        canonicalJson(manifest.permissions) !== canonicalJson(proposal.permissions)) {
      throw new Error("Skill capabilities, dependencies, or permissions differ from the approved proposal.");
    }
    if (manifest.dependencies.length) {
      throw new Error("External skill dependencies are not installed or executed by the isolated worker runtime.");
    }
  }

  private validateContent(entries: GitTreeEntry[], contents: Map<string, Buffer>, manifest: SkillManifest): void {
    const licenseFile = [...contents].find(([path]) => /^(license|copying)(?:\.|$)/i.test(path))?.[1];
    if (!licenseFile || !this.licenseMatches(manifest.license, licenseFile.toString("utf8"))) {
      throw new Error("Repository license file is missing or does not match the declared license.");
    }
    const packageJson = contents.get("package.json");
    if (manifest.dependencies.length && !packageJson) throw new Error("Declared dependencies require package.json for validation.");
    if (packageJson) {
      const parsed = z.object({
        dependencies: z.record(z.string(), z.string()).optional(),
        devDependencies: z.record(z.string(), z.string()).optional(),
        scripts: z.record(z.string(), z.string()).optional()
      }).passthrough().parse(JSON.parse(packageJson.toString("utf8")));
      const dependencies = parsed.dependencies ?? {};
      if (manifest.dependencies.some(({ name, version }) => dependencies[name] !== version) ||
          Object.keys(dependencies).length !== manifest.dependencies.length) {
        throw new Error("Manifest dependencies do not match exact production dependency versions in package.json.");
      }
      if (parsed.devDependencies && Object.keys(parsed.devDependencies).length) throw new Error("Development dependencies are not permitted in skill packages.");
      if (parsed.scripts && Object.keys(parsed.scripts).length) throw new Error("Package scripts are not permitted in skill packages.");
    }
    const findings = [...contents].filter(([path]) => /\.(?:js|cjs|mjs|ts)$/i.test(path)).flatMap(([path, buffer]) => {
      const text = buffer.toString("utf8");
      if (text.includes("\0")) throw new Error(`Unexpected binary file '${path}'.`);
      return SUSPICIOUS_PATTERNS.filter(([pattern]) => pattern.test(text)).map(([, finding]) => `${path}: ${finding}`);
    });
    if (findings.length) throw new Error(`Source inspection rejected suspicious content: ${findings.join(" ")}`);
  }

  private licenseMatches(spdx: string, text: string): boolean {
    const normalized = text.toLowerCase();
    const markers: Record<string, string[]> = {
      MIT: ["mit license", "permission is hereby granted"],
      "Apache-2.0": ["apache license", "version 2.0"],
      "BSD-2-Clause": ["redistribution and use in source and binary forms"],
      "BSD-3-Clause": ["redistribution and use in source and binary forms"],
      ISC: ["isc license", "permission to use, copy, modify, and/or distribute"],
      "0BSD": ["permission to use, copy, modify, and/or distribute"],
      Unlicense: ["this is free and unencumbered software"],
      "CC0-1.0": ["creative commons legal code", "cc0 1.0"]
    };
    const required = markers[spdx];
    return !!required && required.every((marker) => normalized.includes(marker));
  }

  private async fetchTree(proposal: SkillProposal, signal?: AbortSignal): Promise<{ entries: GitTreeEntry[]; contents: Map<string, Buffer> }> {
    const repository = encodeURIComponent(proposal.repository).replace("%2F", "/");
    const commit = await this.github(`https://api.github.com/repos/${repository}/commits/${proposal.commit}`, signal);
    const commitData = z.object({
      sha: z.string().regex(/^[a-f0-9]{40}$/),
      commit: z.object({ tree: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }).passthrough() }).passthrough()
    }).passthrough().parse(await commit.json());
    if (commitData.sha !== proposal.commit) throw new Error("GitHub did not return the exact approved commit.");
    const treeResponse = await this.github(`https://api.github.com/repos/${repository}/git/trees/${proposal.commit}?recursive=1`, signal);
    const tree = z.object({
      sha: z.string().regex(/^[a-f0-9]{40}$/),
      truncated: z.boolean(),
      tree: z.array(z.object({
        path: z.string(), mode: z.string(), type: z.string(),
        sha: z.string(), size: z.number().int().nonnegative().optional()
      }).passthrough())
    }).passthrough().parse(await treeResponse.json());
    if (tree.sha !== commitData.commit.tree.sha) throw new Error("Repository tree does not match the approved commit.");
    if (tree.truncated) throw new Error("Repository tree is truncated or invalid.");
    const entries = tree.tree.filter((entry) => entry.type !== "tree");
    if (entries.length > 500) throw new Error("Repository exceeds the 500-file acquisition limit.");
    let totalBytes = 0;
    for (const entry of entries) {
      this.validateTreeEntry(entry);
      totalBytes += entry.size ?? 0;
      if (totalBytes > 25 * 1024 * 1024) throw new Error("Repository exceeds the 25 MiB acquisition limit.");
    }
    const contents = new Map<string, Buffer>();
    for (let offset = 0; offset < entries.length; offset += 8) {
      await Promise.all(entries.slice(offset, offset + 8).map(async (entry) => {
        const response = await this.github(`https://api.github.com/repos/${repository}/git/blobs/${entry.sha}`, signal);
        const blob = z.object({
          encoding: z.literal("base64"),
          content: z.string(),
          size: z.number().int().nonnegative().optional()
        }).passthrough().parse(await response.json());
        const content = Buffer.from(blob.content.replace(/\s/g, ""), "base64");
        if (content.byteLength > 5 * 1024 * 1024 || (entry.size !== undefined && content.byteLength !== entry.size) ||
            (blob.size !== undefined && content.byteLength !== blob.size)) {
          throw new Error(`GitHub blob '${entry.path}' has an invalid or excessive size.`);
        }
        const verifiedSha = createHash("sha1").update(`blob ${content.byteLength}\0`).update(content).digest("hex");
        if (verifiedSha !== entry.sha) throw new Error(`GitHub blob '${entry.path}' does not match the pinned tree object ID.`);
        totalBytes += content.byteLength - (entry.size ?? 0);
        if (totalBytes > 25 * 1024 * 1024) throw new Error("Repository exceeds the 25 MiB acquisition limit.");
        contents.set(entry.path, content);
      }));
    }
    return { entries, contents };
  }

  private validateTreeEntry(entry: GitTreeEntry): void {
    const normalized = posix.normalize(entry.path);
    if (!entry.path || entry.path.includes("\0") || entry.path.includes("\\") ||
        entry.path.startsWith("/") || normalized !== entry.path || normalized === ".." ||
        normalized.startsWith("../") || normalized.split("/").some((part) => part === "." || part === "..")) {
      throw new Error(`Repository contains an unsafe path: '${entry.path}'.`);
    }
    if (entry.type !== "blob" || !["100644"].includes(entry.mode)) {
      throw new Error(`Repository contains a symlink, executable, submodule, or unsupported tree entry: '${entry.path}'.`);
    }
    const leaf = entry.path.split("/").at(-1) ?? "";
    if (entry.path.includes("/") || !ALLOWED_FILES.test(leaf) || entry.path.split("/").some((part) => part.startsWith("." ) && ![".gitignore", ".npmignore"].includes(part))) {
      throw new Error(`Repository contains an unexpected file: '${entry.path}'.`);
    }
    if (!/^[a-f0-9]{40}$/.test(entry.sha)) throw new Error(`Repository file '${entry.path}' has an invalid Git object ID.`);
  }

  private async installFiles(manifest: SkillManifest, contents: Map<string, Buffer>): Promise<string> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if (await realpath(this.root) !== this.root) throw new Error("Skill installation root must be canonical and must not be a symlink.");
    const folder = `${manifest.id}-${manifest.version}-${manifest.source.commit.slice(0, 12)}`;
    const destination = resolve(this.root, folder);
    if (!destination.startsWith(`${this.root}${sep}`)) throw new Error("Installation path escapes the skill root.");
    try {
      await lstat(destination);
      throw new Error("This skill ID and version are already installed.");
    } catch (error) {
      if (error instanceof Error && error.message.includes("already installed")) throw error;
      if (error && typeof error === "object" && "code" in error && error.code !== "ENOENT") throw error;
    }
    await mkdir(destination, { mode: 0o700 });
    try {
      for (const [path, content] of contents) {
        const target = resolve(destination, path);
        if (!target.startsWith(`${destination}${sep}`)) throw new Error("Repository path escapes installation directory.");
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        try { await file.writeFile(content); } finally { await file.close(); }
      }
    } catch (error) {
      await rm(destination, { recursive: true, force: true });
      throw error;
    }
    return destination;
  }

  private async github(url: string, signal?: AbortSignal): Promise<Response> {
    const response = await this.fetcher(url, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "agent-skill-acquisition",
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {})
      },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000)
    });
    if (!response.ok) throw new Error(`GitHub acquisition request failed with status ${response.status}.`);
    return response;
  }

  private async setActivity(id: string, proposal: SkillProposal, state: SkillState, detail: string | null): Promise<void> {
    await this.registry.update((document) => {
      const current = document.activities.find((item) =>
        item.id === id || (item.repository === proposal.repository && item.commit === proposal.commit)
      );
      if (current) {
        current.state = state;
        current.updatedAt = new Date().toISOString();
        current.detail = detail;
      } else {
        document.activities.push({
          id,
          repository: proposal.repository,
          commit: proposal.commit,
          state,
          updatedAt: new Date().toISOString(),
          detail
        });
      }
    });
  }
}
