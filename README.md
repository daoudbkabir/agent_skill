# Agent Skill Platform

An open-source, approval-first AI agent workspace. The project is being developed incrementally with explicit security boundaries, testable modules, and no paid-provider dependency by default.

> **Status:** Early foundation (v0.1.0). This is not yet a production-ready agent platform.

## Current foundation

- npm workspaces monorepo
- Shared TypeScript configuration
- Fastify API with validated environment configuration
- Stateful task orchestration core with bounded parallel agent execution
- Task lifecycle, cancellation, shared context, and event history
- Health endpoint and API test
- React + Vite frontend shell
- Shared Zod contract package
- GitHub Actions CI scaffold
- Docker Compose development setup

## Repository layout

```text
apps/
  api/                 Fastify API
  web/                 React + Vite workspace UI
packages/
  contracts/           Shared runtime schemas and TypeScript types
docs/
  architecture/        Architecture decisions and system boundaries
  decisions/           Project decision log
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

Never commit credentials, access tokens, personal data, or real environment files. Use `.env.example` as a template. Report security issues privately to the repository owner rather than publishing exploit details.

## Roadmap

See [Architecture](docs/architecture/OVERVIEW.md) and [Decision log](docs/decisions/DECISIONS.md).
