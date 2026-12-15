# Dynamic Skills

**Status:** Internal Milestone 6 domain services are implemented. The subsystem is not exposed over HTTP and is not production-ready.

## Trust and lifecycle

The skills module separates GitHub discovery from acquisition. Discovery reads repository metadata, the latest commit, release metadata, and the recursive tree listing. A repository is not returned unless `skill.json` is present at the pinned commit, validates against the manifest schema, matches the repository and commit, and declares a capability that exactly or structurally matches a requested capability. Capability identifiers are normalized across dots, underscores, and hyphens; incidental description keywords are never converted into capabilities. Partial namespace matches (for example `filesystem` matching `filesystem.write`) are lower-confidence than exact matches.

Candidate scores combine independent signals: verified exact/namespace capability declarations, task metadata overlap, recent maintenance, stars as a small supporting signal, SPDX license compatibility, README presence, test-file/config presence, dependency complexity, and controlled-runtime compatibility. Stars never dominate the score. Missing README, test evidence, release, or a supported runtime reduces the score; unsupported/incompatible information is clearly marked unknown or missing. The returned evidence includes the score breakdown. File and README presence proves only presence, not quality or safety. GitHub repository search does not verify a vulnerability history or execute tests.

Test evidence scores are independent and bounded: test files contribute 5 points when at least one is present, test configuration contributes 3 points when at least one is present, and counts above these thresholds do not increase the score. Zero or negative counts contribute zero. The breakdown includes `testFiles` and `testConfigs` separately.

Discovery must never install or enable a skill. The stateful registry records each repository/commit as `discovered`, then `proposed` when an approval proposal is created. The lifecycle is:

```text
discovered -> proposed -> approved -> downloading -> validating -> installed
                                                               -> enabled
enabled -> disabled -> enabled (approved rollback)
installed/disabled -> removed (approved uninstall)
any acquisition/validation failure -> failed
```

Installation, enabling, disabling, updating, rollback, uninstall, and invocation-sensitive actions use separate explicit approvals where the operation is consequential. The proposal digest is SHA-256 over canonical JSON of the complete proposal: repository, pinned commit, license, manifest digest, requested action, capabilities, dependencies, permissions, explanation, findings, and limitations. Approval decisions and consumption check the digest, expiry, status, requested action, and exact artifact. An approval is single-use and cannot authorize another action or artifact. The approval actor must be supplied by trusted server-side identity code; it must not be trusted from a client request.

Updates additionally require `requestedAction: "skill.update"`, matching skill ID and target manifest version, a repository and license matching the active installation, and a pinned commit different from the active revision. Install approvals, wrong revisions, wrong skill IDs, wrong manifest digests, expired/rejected/cancelled/consumed approvals, and approvals for other operations are rejected. The target cannot change capabilities, permissions, or worker runtime operation; failed acquisition or validation restores the previous enabled/disabled state and removes a rejected target.

## Acquisition and manifest

`skill.json` must pass `SkillManifestSchema`. It contains:

```json
{
  "id": "sample-skill",
  "version": "1.0.0",
  "name": "Sample Skill",
  "description": "A task-specific adapter.",
  "source": {
    "repository": "owner/sample-skill",
    "commit": "0123456789abcdef0123456789abcdef01234567"
  },
  "license": "MIT",
  "capabilities": ["filesystem.read"],
  "inputSchema": { "type": "object" },
  "outputSchema": { "type": "string" },
  "dependencies": [],
  "runtime": { "kind": "worker-operation", "operation": "filesystem.read" },
  "permissions": ["filesystem.read"]
}
```

The manifest source must exactly equal the approved repository and commit. A canonical SHA-256 manifest digest must exactly equal the proposal. Capabilities, dependency list, and permissions must exactly equal the proposal. Required capabilities must be declared as permissions. JSON Schema support is intentionally limited to a validated subset (basic types, properties, required, items, enums, and simple bounds); unsupported keywords fail validation.

The default accepted SPDX licenses are MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, Unlicense, and CC0-1.0. The source must include a matching license file. The GitHub commit, tree entries, and SHA-1 Git blob object IDs are verified. Symlinks, executable files, submodules, traversal paths, unsupported/binary files, oversized or truncated trees, duplicate skill versions, package lifecycle hooks, development dependencies, and suspicious executable-code patterns are rejected. Installed scripts are never executed. Third-party dependencies are currently rejected rather than installed.

Each successful installation records its approval digest, pinned commit, content tree digest, and file count. Registry state is stored as a mode-0600 JSON file with atomic replacement; package files are written mode 0600 under a dedicated mode-0700 install root. Installations have immutable ID/version/commit-derived directories. Uninstall only removes that directory; it does not clean task workspaces or other user data.

## Runtime and capability boundary

The runtime accepts only the manifest's single declared `worker-operation` from the worker allowlist. It does not import or execute repository JavaScript. Invocation validates input and worker output against the supported JSON Schema subset, checks every declared permission against the task-and-agent `CapabilityPolicy`, then dispatches through `SecureToolExecutor` to the Milestone 5 `WorkerManager`. The worker remains bound to its server-assigned task workspace, existing timeout/memory/frame limits apply, and executor audit events record invocation outcomes. A missing grant is denied; enabling never creates a grant.

Skill tool registrations are version-aware: the executor tool ID is `skill.<id>@<version>.invoke`. Disabling, replacing, rolling back, and uninstalling invalidate the active or stale registration. Enabling registers only the validated active version and removes registrations from other versions of the same skill ID. Capability changes are not permitted by the update operation: the target manifest must retain the same capabilities, permissions, and worker runtime operation. A target that differs is rejected and removed, and a previously enabled version is restored. Invocation always rechecks task-scoped capability grants and is dispatched only through `SecureToolExecutor`; downloaded files cannot register arbitrary tools.

Current operations are the existing worker operations: `echo`, selected filesystem operations, and selected browser operations. Skills that need arbitrary packages, scripts, new worker operations, network access, or custom execution logic cannot currently run.

## Internal API contract

The implementation is available through `createWorkerRuntime()`:

- `skills.discovery.search(task, capabilities, limit?)` returns ranked candidates with commit, license, evidence, and limitations.
- `skills.registry.requestApproval(proposal, ttl?)` creates a pending approval and returns its digest.
- `skills.registry.decideApproval(id, "approved" | "rejected", trustedActor, digest)` records an exact human decision.
- `skills.acquisition.install(id, proposal, digest, signal?)` consumes approval, acquires and validates the pinned source, and records provenance.
- `skills.lifecycle.requestEnableApproval(...)` and `enable(...)` require a separate exact approval.
- `skills.lifecycle.requestDisableApproval(...)` / `disableApproved(...)`, `update(...)`, `requestRollbackApproval(...)` / `rollback(...)`, and `requestUninstallApproval(...)` / `uninstall(...)` manage lifecycle. Direct disable is denied and requires approval.
- `skills.lifecycle.invoke(...)` executes only an enabled skill through a worker and declared capabilities.

The shared package `@agent-skill/contracts` defines the discovery, gap-report, candidate, proposal, and approval decision shapes. `apps/api/src/server.ts` currently exposes only `GET /health`; there are deliberately no unauthenticated discovery, install, approval, or invocation routes. Add authenticated ownership checks and a trusted human approval UI/API before exposing these methods.

## Local configuration

Create the worker runtime with a task workspace root and a separate durable skill root:

```ts
const runtime = createWorkerRuntime({
  workspaceRoot: "/var/lib/agent-skill/workspaces",
  skillRoot: "/var/lib/agent-skill/skills"
});
```

The skill root contains `registry.json` and `installed/`. Keep it outside task workspaces, give it restrictive ownership/permissions, back it up with the registry, and do not share it between untrusted tenants. Set `GITHUB_TOKEN` to a least-privilege token to improve GitHub API rate limits; public read access can work without a token. Do not put credentials in the skill manifest or pass them to workers.

An application integration should display the full proposal and digest-bound details to a human, record a decision using an authenticated actor identity, and only then call the install/enable service. The included services are internal library APIs, not a standalone CLI or user-facing installation UI.

## Limitations and production gates

- Registry writes are serialized only within one process. Atomic JSON replacement does not provide multi-process compare-and-swap; concurrent API replicas require a transactional database.
- Capability grants and `SecureToolExecutor` audit records remain process-local. Registry data survives process restart, but grants/audit do not.
- The repository API is not an authenticated user-facing API. Ownership, roles, CSRF/rate-limit policy, approval UI, and public endpoint contracts remain to be integrated.
- Discovery cannot verify public vulnerability history, run a test suite, or inspect source before approval. It reports those limits; source checks happen after approval and before installation.
- The allowlist and heuristic source scan are not a full security review or sandbox. The Milestone 5 worker is a controlled child process, not an OS/container sandbox. Do not treat installed skills as production-safe.
- External skill dependencies and arbitrary skill code are not supported. No npm/pip hooks or downloaded scripts are run.
