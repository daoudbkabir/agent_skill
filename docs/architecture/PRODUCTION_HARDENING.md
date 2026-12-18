# Production Hardening Roadmap

**Status:** In progress. The HTTP response-header baseline and PostgreSQL task repository are implemented and the API now selects the configured adapter at startup. Approval and audit persistence are still pending; passing unit tests does not make the platform production-ready.

## Milestone 7 — HTTP boundary baseline

Implemented:
- Restrictive response headers on successful and error responses:
  - `X-Content-Type-Options: nosniff`
  - `X-Frame-Options: DENY`
  - `Referrer-Policy: no-referrer`
  - restrictive `Permissions-Policy`
  - deny-by-default `Content-Security-Policy`
  - `Cache-Control: no-store`
- Automated tests cover both the health route and unknown-route responses.
- Reverse-proxy trust remains disabled. Do not enable `trustProxy` without an explicitly configured trusted proxy boundary.

These headers are a baseline for the current JSON-only API. They are not authentication, authorization, CSRF protection, rate limiting, or a substitute for an API gateway. The current web app must not be treated as an authenticated control plane.

## Remaining production gates

### 1. Identity and authorization
- Add a maintained authentication integration (OIDC/OAuth2 or equivalent).
- Derive actor IDs only from verified server-side sessions/tokens.
- Enforce user, organization, task, and resource ownership checks.
- Add CSRF defenses if browser cookies are used.
- Add login/session lifecycle, token rotation, revocation, and security tests.

### 2. Durable transactional persistence
Implemented foundation:
- PostgreSQL 17 is the documented database target for the first durable storage slice.
- `PostgresTaskRepository` stores task records in JSONB and uses a transaction with `SELECT FOR UPDATE` for cross-process task mutation serialization.
- An idempotent initial schema setup command and optional Compose PostgreSQL service are available. This is not yet a versioned migration ledger.

Remaining:
- Add versioned migrations and least-privilege database credentials.
- Persist approvals, capability grants, skill registry metadata, and audit records.
- Consume approvals with a single conditional database transaction so concurrent API replicas cannot replay one approval.
- Add restart, concurrent-consumer, migration, backup, and restore tests.

### 3. Worker isolation
- Move untrusted skill/tool execution out of the API container.
- Use per-task isolated containers or a stronger sandbox with non-root identity, read-only root filesystem, resource quotas, syscall restrictions, and explicit network egress policy.
- Do not mount API secrets or other users' workspaces into workers.
- Treat DNS validation alone as insufficient egress control.
- Add adversarial tests for path traversal, symlink races, process escape, network access, and resource exhaustion.

### 4. Operational controls
- Add structured redacted logs, metrics, tracing, alerting, and audit retention.
- Add bounded request and task quotas at a trusted edge/API layer.
- Define backup, restore, incident response, and key-rotation procedures.
- Pin container base images and dependencies; add dependency and image vulnerability scanning.
- Validate deployment settings and secrets at startup.

### 5. Release gates
A production release requires all of the following:
- authenticated API and authorization integration tests;
- transactional persistence and multi-replica approval replay tests;
- isolated-worker security tests;
- documented deployment and recovery procedure;
- clean CI, dependency audit, and container scan;
- an explicit operator review of any paid model/provider configuration.

## Current deployment warning

The repository is still an early-development platform. The API currently exposes only a health endpoint; task execution, model gateway, approval, and skill lifecycle are internal services. The task repository is registered for internal modules but no task HTTP routes are exposed. The existing worker process boundary is not a hardened OS/container sandbox. Do not expose tool execution to public traffic or deploy this as a production multi-user service yet.
