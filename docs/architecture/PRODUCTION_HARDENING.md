# Production Hardening Roadmap

**Status:** In progress. HTTP response-header baseline and PostgreSQL persistence for tasks, approvals, audit events, and task-scoped capability grants are implemented. Authentication, durable skill registry metadata, database role hardening, and isolated worker execution remain outstanding.

## HTTP boundary baseline

Restrictive response headers are applied to success and error responses. Reverse-proxy trust remains disabled. These headers are not authentication, authorization, CSRF protection, rate limiting, or an API gateway.

## Durable persistence

Implemented:
- PostgreSQL task JSONB storage with row-locked transactional updates.
- PostgreSQL approval storage with row-locked state transitions and transaction-scoped action-digest advisory locks for duplicate request coalescing.
- Single-use approval consumption is serialized by the database row lock across API processes.
- PostgreSQL audit append/list storage; raw tool arguments are not persisted.
- PostgreSQL task/agent/capability grant persistence; grant revocation is visible across API instances on the next permission check.
- Versioned migration ledger with an idempotent initial migration.
- CI PostgreSQL service and integration tests using independent connection pools.

Remaining:
- Further versioned migrations as schema evolves.
- Least-privilege database roles, database-enforced append-only audit permissions, and retention/archival.
- Restart, backup/restore, failure-injection, and load testing against production-like PostgreSQL.
- Durable skill registry metadata.

## Identity and authorization

- Add maintained OIDC/OAuth2 authentication.
- Derive actor IDs and grantor IDs only from verified server-side sessions/tokens.
- Enforce user, organization, task, and resource ownership checks.
- Add CSRF defenses if browser cookies are used, and session/token rotation and revocation.
- Ensure grant/revoke operations are exposed only through authenticated, authorized control-plane routes. No public permission-management routes are exposed yet.

## Worker isolation

- Move untrusted skill/tool execution out of the API container.
- Use per-task isolated containers or a stronger sandbox with non-root identity, read-only root filesystem, resource quotas, syscall restrictions, and explicit network egress policy.
- Do not mount API secrets or other users' workspaces into workers.
- Add adversarial path traversal, symlink race, process escape, network, and resource-exhaustion tests.

## Current deployment warning

The API currently exposes only a health endpoint; task execution, model gateway, approval, capability administration, and skill lifecycle are internal services. The worker process boundary is not a hardened OS/container sandbox. Do not expose tool execution to public traffic or deploy this as a production multi-user service.
