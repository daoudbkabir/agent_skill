import { z } from "zod";

const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const capabilitySchema = z.string().min(3).max(128).regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/);

export const SkillRuntimeSchema = z.object({
  kind: z.literal("worker-operation"),
  operation: z.enum([
    "echo",
    "filesystem.read",
    "filesystem.write",
    "filesystem.list",
    "browser.navigate",
    "browser.inspect",
    "browser.screenshot",
    "browser.form",
    "browser.download"
  ])
}).strict();

export const SkillDependencySchema = z.object({
  name: z.string().min(1).max(214),
  version: z.string().min(1).max(128)
}).strict();

export const SkillManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/),
  version: z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/),
  name: z.string().min(1).max(128),
  description: z.string().min(1).max(2_000),
  source: z.object({
    repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
    commit: z.string().regex(/^[a-f0-9]{40}$/)
  }).strict(),
  license: z.string().min(1).max(128),
  capabilities: z.array(capabilitySchema).max(64),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()),
  dependencies: z.array(SkillDependencySchema).max(128),
  runtime: SkillRuntimeSchema,
  permissions: z.array(capabilitySchema).max(64)
}).strict().superRefine((manifest, context) => {
  if (new Set(manifest.capabilities).size !== manifest.capabilities.length) {
    context.addIssue({ code: "custom", path: ["capabilities"], message: "Capabilities must be unique." });
  }
  if (new Set(manifest.permissions).size !== manifest.permissions.length) {
    context.addIssue({ code: "custom", path: ["permissions"], message: "Permissions must be unique." });
  }
  if (manifest.capabilities.some((capability) => !manifest.permissions.includes(capability))) {
    context.addIssue({ code: "custom", path: ["permissions"], message: "Every required capability must be explicitly requested." });
  }
  if (new Set(manifest.dependencies.map(({ name }) => name)).size !== manifest.dependencies.length) {
    context.addIssue({ code: "custom", path: ["dependencies"], message: "Dependencies must be unique." });
  }
});

export type SkillManifest = z.infer<typeof SkillManifestSchema>;
export const SkillStateSchema = z.enum([
  "discovered", "proposed", "approved", "downloading", "validating",
  "installed", "enabled", "disabled", "failed", "removed", "rejected", "expired"
]);
export type SkillState = z.infer<typeof SkillStateSchema>;

export const SkillProposalSchema = z.object({
  skillId: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/),
  manifestVersion: z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/),
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  license: z.string().min(1).max(128),
  manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  requestedAction: z.enum([
    "skill.install", "skill.enable", "skill.disable", "skill.update",
    "skill.rollback", "skill.uninstall", "skill.invoke"
  ]),
  capabilities: z.array(capabilitySchema).max(64),
  dependencies: z.array(SkillDependencySchema).max(128),
  permissions: z.array(capabilitySchema).max(64),
  explanation: z.string().min(1).max(2_000),
  securityFindings: z.array(z.string().max(500)).max(100),
  limitations: z.array(z.string().max(500)).max(100)
}).strict();
export type SkillProposal = z.infer<typeof SkillProposalSchema>;

export const SkillRegistryEntrySchema = z.object({
  manifest: SkillManifestSchema,
  state: SkillStateSchema,
  validationStatus: z.enum(["pending", "valid", "invalid"]),
  installedAt: z.string().datetime(),
  provenance: z.object({
    proposalDigest: digestSchema,
    treeDigest: digestSchema,
    files: z.number().int().nonnegative()
  }).strict()
}).strict();
export type SkillInstallation = z.infer<typeof SkillRegistryEntrySchema>;

export interface SkillApproval {
  id: string;
  digest: string;
  proposal: SkillProposal;
  status: "pending" | "approved" | "rejected" | "expired" | "consumed";
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
}
export type SkillRegistryEntry = SkillInstallation;

export const SkillRegistryDocumentSchema = z.object({
  version: z.literal(1),
  activities: z.array(z.object({
    id: z.string().uuid(),
    repository: z.string(),
    commit: z.string().regex(/^[a-f0-9]{40}$/),
    state: SkillStateSchema,
    updatedAt: z.string().datetime(),
    detail: z.string().max(2_000).nullable()
  }).strict()),
  installations: z.array(SkillRegistryEntrySchema),
  approvals: z.array(z.object({
    id: z.string().uuid(),
    digest: digestSchema,
    proposal: SkillProposalSchema,
    status: z.enum(["pending", "approved", "rejected", "expired", "consumed"]),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    decidedAt: z.string().datetime().nullable(),
    decidedBy: z.string().nullable()
  }).strict())
}).strict();

export type SkillRegistryDocument = z.infer<typeof SkillRegistryDocumentSchema>;
