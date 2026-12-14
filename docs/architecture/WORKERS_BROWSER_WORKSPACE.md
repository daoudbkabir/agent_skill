# Workers, Browser, and Workspace (Milestone 5)

**Status:** Internal isolated-worker foundation implemented. Public API integration, durable persistence, and production browser automation remain pending.

## Worker architecture

`WorkerManager` owns short-lived child processes. A task is assigned to one worker at a time; repeated operations for the same task reuse that worker, while different tasks receive separate processes. Requests and responses use newline-delimited JSON frames validated with Zod. The manager enforces a worker-count limit, readiness before dispatch, per-operation timeout, cancellation by process termination, a V8 old-space limit, and a protocol-frame limit. Child exit, protocol errors, stdin failures, and failed operations reject pending requests and remove the task assignment so a later operation can recover with a fresh worker.

The child worker exposes an allowlisted reference operation set only: echo/sleep for lifecycle tests, constrained workspace file operations, and a browser-session façade. It does not evaluate generated JavaScript, load arbitrary modules, inherit application environment variables, or receive provider credentials. The API process dispatches to the manager; it does not execute generated code directly.

The current process boundary is a defense-in-depth worker boundary, not a hardened container or VM. Node child processes share the host kernel and user identity. Production deployment must add OS/container sandboxing, seccomp/AppArmor or an equivalent policy, cgroups, a non-privileged worker account, read-only base images, egress policy, and durable worker supervision.

## Workspace security

`WorkspaceManager` creates a unique task directory below a configured root, applies restrictive permissions, resolves paths beneath the task directory, rejects traversal and NUL bytes, checks real paths to block symlink escapes, caps file size, and supports explicit cleanup. `WorkspaceWorkerSession` defines the lifecycle: create and register a server-owned task workspace, assign it to the worker, then terminate and clean it up. Filesystem operations fail closed if that lifecycle has not run; there is no `process.cwd()` fallback. The child independently enforces canonical realpath containment, rejects symlink escapes, uses `O_NOFOLLOW` for writes where available, and enforces the configured file-size limit. Callers cannot select a workspace root in tool arguments.

Workspace roots must be created outside the application source tree and must not contain secrets. Cleanup is best-effort on process failure; durable deployments need startup orphan cleanup and quota monitoring.

## Browser worker

`BrowserWorker` provides lifecycle operations for navigation, inspection, screenshot capture, form staging, and download requests. `registerBrowserTools` registers each operation with `SecureToolExecutor`, preserving task/agent capability checks, action-bound approvals, single-use approval consumption, and audit events. The reference worker maintains session state inside the child process and returns a placeholder screenshot/download result; it does not make unrestricted network requests or drive a real browser engine yet.

A production browser adapter must run the browser in a separate sandbox, restrict destinations and downloads, isolate cookies/storage per task, redact secrets from logs, enforce navigation and upload policies, and require approval for submit/send/publish/download actions according to policy.

## Integration rule

All worker-backed tools must be registered with `SecureToolExecutor`. Direct calls to raw worker handlers are not an authorization path. The existing approval, capability, and audit repositories remain in-memory and actor identities remain dependent on a trusted authentication adapter; these limitations are unchanged and prevent a production-readiness claim.
