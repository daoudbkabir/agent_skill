# PostgreSQL Task Persistence

This milestone adds the first durable storage adapter for task records.

## What is included

- `PostgresTaskRepository` implements the existing `TaskRepository` contract.
- Task mutations use a database transaction and `SELECT ... FOR UPDATE`, so updates to one task serialize across API processes.
- The JSONB record preserves the existing task domain shape; indexed columns support task status and creation-time queries.
- `npm run db:migrate --workspace @agent-skill/api` creates the task table and indexes.
- Docker Compose includes an optional PostgreSQL 17 service with a persistent named volume.

## Local setup

1. Set a strong `POSTGRES_PASSWORD` in the root `.env` file.
2. Set `DATABASE_URL=postgresql://agent_skill:<password>@localhost:5432/agent_skill` in the same file.
3. Start the database with `docker compose up -d postgres`.
4. Run `npm run db:migrate --workspace @agent-skill/api`.

## Important limitations

- API startup now selects the PostgreSQL adapter when `DATABASE_URL` is set, verifies connectivity and the migrated `agent_tasks` table, and exposes the repository to internal modules as `app.taskRepository`. Without `DATABASE_URL`, it deliberately uses the in-memory adapter. A configured but unavailable or unmigrated database causes startup to fail rather than silently losing durability.
- Approval records, audit events, and capability grants remain in-memory.
- Migrations are intentionally not run automatically on API startup; deploy the schema with the explicit migration command before starting the API.
- Configure database TLS, backups, credential rotation, network policy, and least-privilege database roles before production use.
- This is a storage foundation, not a production-ready deployment.
