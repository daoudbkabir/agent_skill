# PostgreSQL Task, Approval, Audit, and Capability Persistence

The PostgreSQL runtime now persists task records, approval decisions, audit events, and task-scoped capability grants.

## Included

- Task updates use transactions and row locks.
- Approval transitions use `SELECT FOR UPDATE`; only one competing request can consume an approved record.
- Duplicate approval creation is serialized by a transaction-scoped advisory lock on the action digest.
- Audit events are append/list records. Raw tool arguments are not stored.
- Capability grants are keyed by task, agent, and capability. Grants survive process restarts; revocation is visible to other API instances on the next authorization check.
- API startup selects PostgreSQL for all persistence repositories when `DATABASE_URL` is configured and fails if the schema is incomplete.
- Migrations now record applied versions in `agent_schema_migrations`. The first migration is idempotent and can adopt databases created by the earlier unversioned schema.

## Local setup

1. Set a strong `POSTGRES_PASSWORD` in the root `.env` file.
2. Set `DATABASE_URL=postgresql://agent_skill:<password>@localhost:5432/agent_skill`.
3. Start PostgreSQL with `docker compose up -d postgres`.
4. Run `npm run db:migrate --workspace @agent-skill/api`.
5. Start the API.

## Verification

CI provisions PostgreSQL 17 and runs integration tests using separate database pools to verify that competing consumers cannot reuse a single approval. Local unit tests still use fake pools for SQL-contract coverage.

To run the real PostgreSQL integration tests locally, set `TEST_DATABASE_URL` and run `npm test` from the repository root.

## Remaining production work

- Authentication and resource ownership enforcement are not implemented.
- Audit rows are not database-enforced append-only; database owners can still alter/delete them.
- Capability grants are task/agent scoped but grantor identity is not yet derived from authenticated server sessions.
- Migrations have a version ledger, but only the initial migration is currently defined.
- Add least-privilege database roles, TLS, backup/restore, credential rotation, retention, and operational monitoring.
- Real multi-process restart/restore and failure-injection testing remains necessary.

This is a persistence milestone, not a production-ready deployment.
