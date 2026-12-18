# PostgreSQL Task, Approval, and Audit Persistence

The PostgreSQL adapter now persists task records, approval decisions, and audit events.

## What is included

- PostgresTaskRepository stores tasks and serializes mutations with transactions and row locks.
- PostgresApprovalRepository stores approvals. State transitions lock the approval row with SELECT FOR UPDATE, so competing API processes cannot both consume the same approved record.
- Approval creation uses a transaction-scoped advisory lock keyed by action digest before checking for an active duplicate.
- PostgresAuditLog appends structured audit records and supports task/agent filtering. Raw tool arguments are not stored; records retain the action digest.
- API startup selects PostgreSQL for all three stores when DATABASE_URL is configured and fails if any required table is missing. Without it, stores are in-memory.
- npm run db:migrate --workspace @agent-skill/api creates the tables and indexes.

## Local setup

1. Set a strong POSTGRES_PASSWORD in the root .env file.
2. Set DATABASE_URL=postgresql://agent_skill:<password>@localhost:5432/agent_skill.
3. Start PostgreSQL with docker compose up -d postgres.
4. Run npm run db:migrate --workspace @agent-skill/api.
5. Start the API.

## Boundaries and limitations

- The migration remains an idempotent initial schema setup, not a versioned migration ledger.
- The audit repository exposes append/list only; database-owner privileges can still alter or delete rows. Enforce append-only permissions with a dedicated restricted database role before production.
- Unit tests use fake PostgreSQL pools; they do not replace a real multi-process PostgreSQL integration test.
- Capability grants and skill registry metadata are still in-memory.
- Configure database TLS, backups, credential rotation, network policy, least-privilege roles, and retention before production.
- This is a persistence foundation, not a production-ready deployment.
