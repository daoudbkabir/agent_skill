# Security, Capabilities, and Human Approval

**Status:** Internal domain module implemented; production integration is pending.

## Components

- `CapabilityPolicy` stores explicit grants scoped to one task, one agent, and one capability. There are no implicit wildcard grants. Grants may expire and may be revoked.
- `SensitiveCapabilityApprovalPolicy` requires approval for destructive or consequential capability verbs, including write, delete, overwrite, execute, publish, submit, send, purchase, transfer, install, deploy, and share.
- `ApprovalService` manages pending, approved, rejected, expired, cancelled, and consumed approval records.
- `SecureToolExecutor` is the server-side dispatch boundary. It checks the capability before tool lookup, verifies action-bound approval when required, re-checks capability immediately before dispatch, and rejects aborted requests.
- `InMemoryAuditLog` records decisions and outcomes. It stores a SHA-256 digest of the action rather than raw tool arguments.

## Approval binding

An approval is bound to the canonical SHA-256 digest of:

- task ID;
- agent ID;
- tool ID;
- capability name;
- complete argument object.

Changing any of these values invalidates the approval. An approval can be consumed once only. Repository writes are serialized in-process so concurrent attempts cannot consume the same approval twice. Concurrent duplicate requests for the same still-active action are coalesced to one approval record.

## Server-side usage

Tool handlers must be registered with `SecureToolExecutor`. Consequential actions must pass through `execute`; they must never call the raw handler directly.

When execution throws `ApprovalRequiredError`, the caller should show the associated pending approval request to a human. The approval decision must be made through the trusted server-side integration and execution must be retried with that approval ID.

The `actorId` passed to approval and audit methods must come from a verified authentication/session layer. It must not be accepted as an arbitrary client-supplied identity. Likewise, capability grants must be issued only by trusted server policy code. The current API has no authentication or approval HTTP routes, so these internal classes are not exposed to unauthenticated callers.

## Current limitations — do not treat as production-ready

- Approval records, capability grants, and audit events are process-local in-memory data. They are lost on restart and are not coordinated across multiple API replicas.
- Atomic single-use enforcement is only guaranteed within one process. Production requires a transactional durable repository with compare-and-swap or row-lock semantics.
- There is no authentication/authorization implementation or human approval UI/API yet. No actor ID is independently authenticated by these domain services.
- Generic tool handlers are still invoked in-process. Milestone 5 adds worker-backed browser and filesystem adapters, but the reference child-process boundary is not a hardened sandbox and does not yet isolate a real browser engine or provide OS-level network policy.
- The security module is not yet wired to task runtime or public tool routes. The API continues to expose only `GET /health`.

## Production integration gates

Before exposing consequential tool execution:

1. Add authenticated human identity and role/ownership checks.
2. Inject trusted policy services for capability grants and approval decisions.
3. Persist approvals, grants, and audit events in a transactional database.
4. Make approval consumption atomic across replicas.
5. Route all tool execution through the executor; prohibit direct handler access.
6. Move untrusted handlers into isolated workers with resource and network restrictions.
7. Add audit retention, tamper resistance, rate limits, and security monitoring.
8. Add integration tests against the actual API authentication and persistence layers.

## Dynamic skill boundary

The skills module keeps its registry and proposal approvals in a separate file-backed repository and requires a distinct digest-bound approval to enable an installed artifact. It verifies pinned Git tree/blob contents and validates manifests and source before recording an installation. Downloaded code and dependencies are not executed; invocation can dispatch only the manifest's allowlisted Milestone 5 worker operation and remains subject to task-scoped capability grants and executor audit.

This does not change the production gates above: file persistence is single-process, the approval actor must come from a trusted integration, and the worker is not an OS/container sandbox. See [Dynamic Skills](DYNAMIC_SKILLS.md) for the install contract and exact limitations.
