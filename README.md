# Agent Skill Platform

An open-source, approval-first AI agent workspace. The project is being developed incrementally with explicit security boundaries, testable modules, and no paid-provider dependency by default.

> **Status:** Early development (v0.1.0). This is not yet a production-ready agent platform.

## Current foundation

- npm workspaces monorepo
- Shared TypeScript configuration
- Fastify API with validated environment configuration and restrictive baseline HTTP security headers
- Stateful task orchestration core with bounded parallel agent execution
- Task lifecycle, cancellation, shared context, and event history
- Internal OpenAI-compatible model gateway with free-first routing, retries, timeout, fallback, and circuit breaking
- Internal security module with task-scoped capabilities, action-bound single-use approvals, and audit events
- Health endpoint and API tests
- React + Vite frontend shell
- Shared Zod contract package
- GitHub Actions CI
- Docker Compose development setup

The model gateway and security/approval engine are internal services. No unauthenticated model or tool-execution endpoints are exposed. See [Model Gateway](docs/architecture/MODEL_GATEWAY.md) and [Security & Approvals](docs/architecture/SECURITY_APPROVALS.md) for configuration and important production limitations.

Dynamic skill discovery, approval, pinned acquisition, lifecycle management, and worker-only invocation are available as internal services. No public skill endpoints or UI are exposed; see [Dynamic Skills](docs/architecture/DYNAMIC_SKILLS.md) for the manifest, approval flow, local storage setup, and security limitations.

The current HTTP header baseline is documented in [Production Hardening](docs/architecture/PRODUCTION_HARDENING.md). It does not provide authentication or make the platform production-ready.

An initial PostgreSQL task repository and schema setup are available as a persistence foundation. The adapter is not yet wired into API runtime; see [PostgreSQL Task Persistence](docs/architecture/POSTGRES_TASK_PERSISTENCE.md) for setup and limitations.

## Repository layout

```text
apps/
  api/                 Fastify API
  web/                 React + Vite workspace UI
packages/
  contracts/           Shared runtime schemas and TypeScript types
docs/
  architecture/        Architecture decisions and system boundaries
  decisions/           Architecture decision log
```

## Requirements

- Node.js 22 or newer
- npm 10 or newer
- Docker Compose (optional)

## Local development

```bash
npm install
npm run dev:api
```

In a second terminal:

```bash
npm run dev:web
```

The API listens on port 3000 by default. The Vite development server prints its local URL on startup.

## Verification

```bash
npm run typecheck
npm test
npm run build
```

## Project principles

1. **Approval first:** consequential actions require server-enforced approval.
2. **Least privilege:** tools receive only the capabilities needed for a task.
3. **Isolation:** untrusted skills and tool execution must run outside the API process.
4. **Provider honesty:** free-tier quotas and outages are visible; paid services are never silently selected.
5. **Auditability:** task state, approvals, and tool actions must be recorded.
6. **Incremental delivery:** a feature is not complete until tests and verification support that claim.

## Security

Never commit credentials, access tokens, personal data, or real environment files. Use .env.example as a template. Report security issues privately to the repository owner rather than publishing exploit details.

## Roadmap

See [Architecture](docs/architecture/OVERVIEW.md), [Model Gateway](docs/architecture/MODEL_GATEWAY.md), [Security & Approvals](docs/architecture/SECURITY_APPROVALS.md), [Dynamic Skills](docs/architecture/DYNAMIC_SKILLS.md), [Production Hardening](docs/architecture/PRODUCTION_HARDENING.md), and [Decision log](docs/decisions/DECISIONS.md).
