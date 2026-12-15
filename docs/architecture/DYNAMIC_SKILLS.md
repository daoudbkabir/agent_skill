# Dynamic Skills

**Status:** Internal Milestone 6 domain services are implemented. The subsystem is not exposed over HTTP and is not production-ready.

## Trust and lifecycle

The skills module separates GitHub discovery from acquisition. Discovery reads repository metadata, the latest commit, release metadata, and the recursive tree listing. It ranks task/capability term overlap, recent maintenance, a recent release, and an allowlisted license; stars are only a supporting signal. Results include evidence and explicit limitations. File names do not prove that tests pass or that a repository is safe.

Discovery must never install or enable a skill. The stateful registry records each repository/commit as `discovered`, then `proposed` when an approval proposal is created. The lifecycle is:

```text
discovered -> proposed -> approved -> downloading -> validating -> installed
                                                               -> enabled
enabled -> disabled -> enabled (approved rollback)
installed/disabled -> removed (approved uninstall)
any acquisition/validation failure -> failed
```

Installation and enabling are separate explicit approvals. The proposal digest is SHA-256 over canonical JSON of the complete proposal: repository, pinned commit, license, capabilities, dependencies, permissions, explanation, findings, and limitations. Approval decisions and consumption check that digest, expiry, status, and exact artifact. An approval is single-use. The approval actor must be supplied by trusted server-side identity code; it must not be trusted from a client request.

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

The manifest source must exactly equal the approved repository and commit. Capabilities, dependency list, and permissions must exactly equal the proposal. Required capabilities must be declared as permissions. JSON Schema support is intentionally limited to a validated subset (basic types, properties, required, items, enums, and simple bounds); unsupported keywords fail validation.

The default accepted SPDX licenses are MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, Unlicense, and CC0-1.0. The source must include a matching license file. The GitHub commit, tree entries, and SHA-1 Git blob object IDs are verified. Symlinks, executable files, submodules, traversal paths, unsupported/binary files, oversized or truncated trees, duplicate skill versions, package lifecycle hooks, development dependencies, and suspicious executable-code patterns are rejected. Installed scripts are never executed. Third-party dependencies are currently rejected rather than installed.

Each successful installation records its approval digest, pinned commit, content tree digest, and file count. Registry state is stored as a mode-0600 JSON file with atomic replacement; package files are written mode 0600 under a dedicated mode-0700 install root. Installations have immutable ID/version/commit-derived directories. Uninstall only removes that directory; it does not clean task workspaces or other user data.

## Runtime and capability boundary

The runtime accepts only the manifest's single declared `worker-operation` from the worker allowlist. It does not import or execute repository JavaScript. Invocation validates input and worker output against the supported JSON Schema subset, checks every declared permission against the task-and-agent `CapabilityPolicy`, then dispatches through `SecureToolExecutor` to the Milestone 5 `WorkerManager`. The worker remains bound to its server-assigned task workspace, existing timeout/memory/frame limits apply, and executor audit events record invocation outcomes. A missing grant is denied; enabling never creates a grant.

Current operations are the existing worker operations: `echo`, selected filesystem operations, and selected browser operations. Skills that need arbitrary packages, scripts, new worker operations, network access, or custom execution logic cannot currently run.

## Internal API contract

The implementation is available through `createWorkerRuntime()`:

- `skills.discovery.search(task, capabilities, limit?)` returns ranked candidates with commit, license, evidence, and limitations.
- `skills.registry.requestApproval(proposal, ttl?)` creates a pending approval and returns its digest.
- `skills.registry.decideApproval(id, "approved" | "rejected", trustedActor, digest)` records an exact human decision.
- `skills.acquisition.install(id, proposal, digest, signal?)` consumes approval, acquires and validates the pinned source, and records provenance.
- `skills.lifecycle.requestEnableApproval(...)` and `enable(...)` require a separate exact approval.
- `skills.lifecycle.disable(...)`, `update(...)`, `requestRollbackApproval(...)` / `rollback(...)`, and `requestUninstallApproval(...)` / `uninstall(...)` manage lifecycle.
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
