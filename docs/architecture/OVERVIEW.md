# Initial Architecture

**Status:** Foundation proposal implemented as scaffolding; detailed subsystem designs remain future work.

## Top-level components

- **Web application:** user workspace and approval UI. It must not hold provider secrets.
- **API:** authentication boundary, task API, policy enforcement, orchestration entry point.
- **Agent runtime:** stateful task lifecycle and delegation. Planned as a separately testable module.
- **Model gateway:** provider adapters, quota accounting, retries and fallback. Paid routes disabled unless explicitly enabled by the operator.
- **Tool workers:** isolated execution for browser, filesystem and generated code tasks.
- **Skill registry:** discovery metadata and reviewed skill versions. Installation and execution require separate approvals.
- **Persistence:** durable task state, audit events, approvals and user-owned memory.

## Trust boundaries

1. Browser/client input is untrusted.
2. Model output is untrusted and cannot grant itself permissions.
3. Skills and downloaded repositories are untrusted until reviewed.
4. Worker processes are isolated from API secrets and other users' data.
5. Approval decisions are checked by the server at execution time; hiding a UI button is not enforcement.

## Initial API boundary

The current API exposes only `GET /health`. No task execution, provider calls, filesystem tools, browser tools, or authentication endpoints are enabled in this milestone.

## Planned execution lifecycle

```text
request -> authenticate -> create task -> plan
        -> policy check -> approval (if required)
        -> scoped worker -> audit result -> response
```

Every state transition will be persisted. Retries must be idempotent where practical, and approval must be bound to a specific action, arguments, task, and expiry.

## Deployment direction

Container-first deployment is the initial target. A free-tier hosting profile will be documented only after validating current platform limits; durable storage, background workers, browser automation, and model quotas may require separate services or operator-managed infrastructure.
