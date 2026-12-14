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
