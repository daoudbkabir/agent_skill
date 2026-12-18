# Production Hardening Roadmap

**Status:** In progress. HTTP response-header baseline and PostgreSQL persistence for tasks, approvals, and audit events are implemented. Capability grants, skill registry metadata, authentication, and hardened worker isolation remain outstanding. Passing CI does not make the platform production-ready.

## HTTP boundary baseline

Restrictive response headers are applied to success and error responses. Reverse-proxy trust remains disabled. These headers are not authentication, authorization, CSRF protection, rate limiting, or an API gateway.

## Durable persistence

Implemented:
- PostgreSQL task JSONB storage with row-locked transactional updates.
- PostgreSQL approval storage with row-locked state transitions and transaction-scoped action-digest advisory locks for duplicate request coalescing.
- Single-use approval consumption is serialized by the database row lock across API processes.
- PostgreSQL audit append/list storage; raw tool arguments are not persisted.
- Explicit idempotent initial schema setup and startup validation of required tables.

Remaining:
- Versioned migrations and least-privilege database roles.
- Durable capability grants and skill registry metadata.
- Real PostgreSQL integration tests across independent connections/processes, plus restart/backup/restore tests.
- Database-level append-only audit permissions and retention/archival policy.

## Identity and authorization
- Add maintained OIDC/OAuth2 authentication.
- Derive actor IDs only from verified server-side sessions/tokens.
- Enforce user, organization, task, and resource ownership checks.
- Add CSRF defenses if browser cookies are used, and session/token rotation and revocation.

## Worker isolation
- Move untrusted skill/tool execution out of the API container.
- Use per-task isolated containers or a stronger sandbox with non-root identity, read-only root filesystem, resource quotas, syscall restrictions, and explicit network egress policy.
- Do not mount API secrets or other users' workspaces into workers.
- Add adversarial path traversal, symlink race, process escape, network, and resource-exhaustion tests.

## Current deployment warning
The API currently exposes only a health endpoint; task execution, model gateway, approval, and skill lifecycle are internal services. The task repository is registered for internal modules but no task HTTP routes are exposed. The worker process boundary is not a hardened OS/container sandbox. Do not expose tool execution to public traffic or deploy this as a production multi-user service.
