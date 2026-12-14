# Decision Log

## 0001 — Incremental modular monorepo

- **Status:** Accepted for foundation
- **Decision:** Use npm workspaces with separate API, web, and shared-contract packages.
- **Reason:** Keeps the initial system deployable and testable in modules without prematurely splitting into distributed services.
- **Trade-off:** A single repository requires clear workspace boundaries and dependency discipline.

## 0002 — Approval-first execution

- **Status:** Accepted as a product/security requirement
- **Decision:** Consequential tool actions must be approved and re-authorized by the server immediately before execution.
- **Reason:** A model response or frontend state is not a trusted authorization source.
- **Trade-off:** Adds interaction latency but prevents UI-only approval bypasses.

## 0003 — No silent paid-provider fallback

- **Status:** Accepted as an operational requirement
- **Decision:** Provider routing defaults to explicitly configured free routes; exhausted quotas must produce a visible blocked/degraded state. Paid routes require explicit operator configuration and user approval.
- **Reason:** Prevent unexpected cost.
- **Trade-off:** Tasks may pause when free capacity is unavailable.

## 0004 — Isolate untrusted skills and tools

- **Status:** Accepted as a security requirement; implementation pending
- **Decision:** Downloaded skills, generated code, browser sessions, and filesystem operations must execute in constrained workers, not in the API process.
- **Reason:** Skills and model outputs are untrusted input.
- **Trade-off:** Worker orchestration and resource limits add infrastructure complexity.

## 0005 — Action-bound, single-use approvals and task-scoped capabilities

- **Status:** Accepted for internal development; production integration pending
- **Decision:** Authorize tools through explicit task/agent/capability grants. Consequential actions require a human approval bound to the exact task, agent, tool, capability, and canonical argument digest. Consume each approval once, immediately before dispatch, and record the decision and outcome in an audit log.
- **Reason:** Prevent capability escalation, approval replay, and time-of-check/time-of-use bypasses.
- **Trade-off:** The initial repository is process-local memory only. Production requires trusted authentication adapters, transactional persistence, cross-replica atomic consumption, and isolated tool workers. The current API must not expose these services directly.
