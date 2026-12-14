# Workers, Browser, and Workspace (Milestone 5)

**Status:** Internal worker/workspace runtime and Playwright browser adapter implemented. Public API integration, durable approval/audit persistence, and per-task OS/container isolation remain pending.

## Worker architecture

`createWorkerRuntime()` is the composition root for the internal runtime. It creates the worker manager, workspace manager/session, capability policy, approval service, audit log, and secure executor, then registers workspace and browser tools with their exact required capabilities. Callers must still grant task/agent-scoped capabilities before execution; the factory does not grant permissions automatically.

`WorkerManager` owns short-lived child processes. A task is assigned to one worker at a time; repeated operations for the same task reuse that worker, while different tasks receive separate processes. Requests and responses use newline-delimited JSON frames validated with Zod. The manager enforces a worker-count limit, readiness before dispatch, per-operation timeout, cancellation by process termination, a V8 old-space limit, and a protocol-frame limit. Filesystem and browser operations for one task are serialized through a per-task queue; task generation changes reject queued work during cancellation or termination. Child exit, protocol errors, stdin failures, and failed operations reject pending requests and remove the task assignment so a later operation can recover with a fresh worker.

The child worker exposes an allowlisted operation set: echo/sleep for lifecycle tests, constrained workspace file operations, and a real Playwright Chromium browser session. It does not evaluate generated JavaScript, load arbitrary modules, inherit the application environment wholesale, or receive provider credentials. Only the minimal PATH, workspace path, file limit, Chromium path, HOME, and TMPDIR values are passed. The API process dispatches to the manager; it does not execute generated code directly.

The child-process boundary is not a per-task OS sandbox: worker processes share the API container, kernel, and container user. The provided Docker runtime runs as an unprivileged user with a read-only root filesystem, dropped Linux capabilities, no-new-privileges, PID/memory/CPU limits, and a dedicated persistent workspace volume. This hardens the service container but does not isolate one task from another at the kernel boundary. Higher-risk deployments should move each worker/browser into a separate container or microVM with seccomp/AppArmor, cgroups, dedicated identity, and network policy.

## Workspace security

`WorkspaceManager` creates a unique task directory below a configured root, applies restrictive permissions, rejects traversal and NUL bytes, caps file size, and supports explicit cleanup. Its read/write/list operations now traverse from held directory descriptors through `/proc/self/fd`, with `O_NOFOLLOW`, non-blocking opens, and file-type checks; they do not validate a path and then reopen it by pathname. Parent directories are created relative to the held parent descriptor. `WorkspaceWorkerSession` serializes start/stop/cleanup transitions per task, makes repeated starts idempotent, and recovers stale partial assignments before creating a new workspace. Filesystem operations fail closed if the server-owned workspace lifecycle has not run; there is no `process.cwd()` fallback. The child worker independently enforces descriptor-anchored access. Callers cannot select a workspace root in tool arguments.

Workspace roots must be created outside the application source tree and must not contain secrets. Cleanup is best-effort on process failure; durable deployments need startup orphan cleanup and quota monitoring.

The descriptor-anchored implementation relies on Linux `/proc/self/fd`, directory file descriptors, and `O_NOFOLLOW`. The parent `WorkspaceManager` and child worker both fail closed when these primitives are unavailable; there is no path-only fallback. Symlink traversal errors are normalized to stable workspace security errors for callers. These controls mitigate symlink/path-swap races, but they are not a substitute for an OS-level sandbox, and filesystem permissions/ownership must still prevent untrusted users from renaming workspace roots.

## Browser worker

`BrowserWorker` drives a real headless Chromium instance through `playwright-core`. One worker process owns one browser context per task, including cookies and storage. Task termination sends SIGTERM so the worker can close Chromium before a bounded SIGKILL fallback. Navigation and each page request permit only credential-free HTTP(S) destinations whose DNS answers are not private, loopback, link-local, multicast, or reserved. Service workers and WebSockets are blocked, and browser page requests are limited to GET/HEAD/OPTIONS so page scripts cannot silently perform state-changing requests. Download redirects are checked individually; response bodies are streamed with a strict byte limit before writing beneath the assigned workspace.

Inspection returns bounded page text and form-control metadata. Screenshots return bounded JPEG data. Form filling matches labels/placeholders and never submits a form. Downloads are saved under `downloads/` in the task workspace and require both a workspace assignment and the sensitive `browser.download` capability, which is approval-gated by default.

The destination checks are defense in depth, not a replacement for network egress filtering. DNS rebinding, unusual resolver behavior, and browser/runtime vulnerabilities require a controlled egress proxy or container network policy. Browser tools must be registered through `SecureToolExecutor`; each tool ID is bound to its exact required capability, and consequential actions require single-use approval.

## Integration rule

All worker-backed tools must be registered with `SecureToolExecutor`. Direct calls to raw worker handlers are not an authorization path. The existing approval, capability, and audit repositories remain in-memory and actor identities remain dependent on a trusted authentication adapter. The API currently exposes health only; the internal worker/browser modules are not yet exposed through authenticated public task endpoints. These limitations prevent a production-readiness claim.
