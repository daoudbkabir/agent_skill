import { z } from "zod";

export const HealthResponseSchema = z.object({
  status: z.literal("ok"),
  service: z.string(),
  timestamp: z.string().datetime()
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;

const CapabilitySchema = z.string().min(3).max(128).regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/);
const SkillDependencySchema = z.object({
  name: z.string().min(1).max(214),
  version: z.string().min(1).max(128)
}).strict();

export const CapabilityGapReportSchema = z.object({
  requested: z.array(CapabilitySchema),
  available: z.array(CapabilitySchema),
  missing: z.array(CapabilitySchema)
}).strict();
export type CapabilityGapReport = z.infer<typeof CapabilityGapReportSchema>;

export const SkillDiscoveryRequestSchema = z.object({
  task: z.string().trim().min(1).max(500),
  capabilities: z.array(CapabilitySchema).max(64),
  limit: z.number().int().min(1).max(25).default(10)
}).strict();
export type SkillDiscoveryRequest = z.infer<typeof SkillDiscoveryRequestSchema>;

export const SkillCandidateSchema = z.object({
  skillId: z.string(),
  manifestVersion: z.string(),
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  url: z.string().url(),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  license: z.string().min(1).max(128),
  capabilities: z.array(CapabilitySchema),
  dependencies: z.array(SkillDependencySchema),
  permissions: z.array(CapabilitySchema),
  manifestVerified: z.literal(true),
  manifestDigest: z.string().regex(/^[a-f0-9]{64}$/),
  latestRelease: z.object({ tag: z.string(), publishedAt: z.string().datetime().nullable() }).strict().nullable(),
  score: z.number().min(0).max(100),
  evidence: z.array(z.string().max(500)),
  securityFindings: z.array(z.string().max(500)),
  limitations: z.array(z.string().max(500))
}).strict();
export type SkillCandidate = z.infer<typeof SkillCandidateSchema>;

export const SkillInstallationProposalSchema = z.object({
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
  capabilities: z.array(CapabilitySchema).max(64),
  dependencies: z.array(SkillDependencySchema).max(128),
  permissions: z.array(CapabilitySchema).max(64),
  explanation: z.string().min(1).max(2_000),
  securityFindings: z.array(z.string().max(500)).max(100),
  limitations: z.array(z.string().max(500)).max(100)
}).strict();
export type SkillInstallationProposal = z.infer<typeof SkillInstallationProposalSchema>;

export const SkillApprovalContractSchema = z.object({
  id: z.string().uuid(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum(["pending", "approved", "rejected", "expired", "consumed"]),
  expiresAt: z.string().datetime()
}).strict();
export type SkillApprovalContract = z.infer<typeof SkillApprovalContractSchema>;

export const SkillApprovalDecisionRequestSchema = z.object({
  approvalId: z.string().uuid(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(["approved", "rejected"]),
  reason: z.string().max(2_000).nullable().optional()
}).strict();
export type SkillApprovalDecisionRequest = z.infer<typeof SkillApprovalDecisionRequestSchema>;
