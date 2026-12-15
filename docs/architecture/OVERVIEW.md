# Initial Architecture

**Status:** Core task runtime, model gateway, and internal security/approval domain modules are implemented. Production integration remains incomplete.

## Top-level components

- **Web application:** user workspace and approval UI. It must not hold provider secrets.
- **API:** authentication boundary, task API, policy enforcement, orchestration entry point.
- **Agent runtime:** stateful task lifecycle and delegation.
- **Model gateway:** provider adapters, quota accounting, retries and fallback. Paid routes disabled unless explicitly enabled by the operator.
- **Security and approval module:** task-scoped capabilities, action-bound human approvals, single-use consumption, and audit events. See [Security & Approvals](SECURITY_APPROVALS.md).
- **Tool workers:** internal child-process execution for constrained browser and filesystem operations; generated-code execution remains disabled. See [Workers, Browser, and Workspace](WORKERS_BROWSER_WORKSPACE.md).
- **Skill registry:** GitHub metadata discovery, digest-bound approvals, pinned acquisition, file-backed skill records, lifecycle management, and worker-only invocation. See [Dynamic Skills](DYNAMIC_SKILLS.md).
- **Persistence:** task state, capability grants, and tool audit events remain process-local. Skill registry and approval records use a local atomic JSON file; multi-process durable storage remains pending.

## Trust boundaries

1. Browser/client input is untrusted.
2. Model output is untrusted and cannot grant itself permissions.
3. Skills and downloaded repositories are untrusted until reviewed.
4. Worker processes must be isolated from API secrets and other users' data.
5. Approval decisions are checked by the server at execution time; hiding a UI button is not enforcement.
6. Capability grants and human approval identities must originate from trusted server-side policy and authentication components.

## Task runtime

The API workspace contains a framework-independent task orchestrator with:
- validated task and agent definitions;
- queued/running/completed/failed/cancelled task states;
- bounded parallel agent workers;
- shared string context with atomic repository updates;
- per-task event history and per-agent output/error state;
- duplicate-execution coalescing and cancellation signals.

The current task repository is process-local memory storage. It is suitable for tests and single-process development only; it does not survive restarts and is not safe for multiple API replicas. Agent handlers must honor the abort signal; hard termination requires isolated workers.

## Model gateway

The internal gateway supports OpenAI-compatible chat completions, free-first provider selection, configurable fallback, bounded retries, timeouts, and process-local circuit breaking. Paid routing is disabled by default. See [Model Gateway](MODEL_GATEWAY.md).

## Security and approval module

The internal security module provides task-and-agent-scoped capability checks, action-bound approval records, expiry and cancellation, single-use atomic consumption within one process, and append-only in-memory audit events. All consequential handlers must be invoked through `SecureToolExecutor`.

This is not yet production-ready: grants, approvals, and audit records are in memory; there is no authenticated approval API or human UI; actor identity must be supplied by a trusted authentication adapter; and tool handlers still execute in-process. See [Security & Approvals](SECURITY_APPROVALS.md) for exact constraints and production gates.

## Initial API boundary

The current API exposes only `GET /health`. No task execution, provider calls, filesystem tools, browser tools, or authentication/approval endpoints are exposed over HTTP. The model gateway and security modules are internal domain services pending authenticated API integration.

Milestone 5 adds an internal worker manager, task workspace boundary, and browser-worker façade. These are not a hardened container sandbox, do not provide a real browser engine yet, and remain unavailable through unauthenticated HTTP routes.

Milestone 6 adds internal dynamic skill services. They are also unavailable through HTTP routes; discovery evidence is limited and arbitrary downloaded code or dependencies are not executed.

## Planned execution lifecycle

```text
request -> authenticate -> create task -> plan
        -> capability policy -> approval (if required)
        -> atomic approval consume -> isolated worker
        -> audit result -> response
```

Production persistence must make state transitions and approval consumption transactional across replicas. Approval must be bound to a specific action, arguments, task, agent, tool, capability, and expiry.

## Deployment direction

Container-first deployment is the initial target. A free-tier hosting profile will be documented only after validating current platform limits; durable storage, background workers, browser automation, and model quotas may require separate services or operator-managed infrastructure.
