export { SkillAcquisitionService } from "./acquisition.js";
export { detectCapabilityGaps, GitHubSkillDiscovery } from "./discovery.js";
export type { CapabilityGapReport, SkillCandidate } from "./discovery.js";
export { SkillLifecycleService } from "./lifecycle.js";
export { canonicalJson, digestProposal, FileSkillRegistry } from "./registry.js";
export {
  SkillDependencySchema,
  SkillManifestSchema,
  SkillProposalSchema,
  SkillRegistryEntrySchema,
  SkillRuntimeSchema,
  SkillStateSchema
} from "./types.js";
export type {
  SkillApproval,
  SkillInstallation,
  SkillManifest,
  SkillProposal,
  SkillRegistryDocument,
  SkillRegistryEntry,
  SkillState
} from "./types.js";
