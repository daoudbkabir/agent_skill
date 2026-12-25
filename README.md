# Autonomous Agent OS

An open-source, approval-first autonomous agent platform. The project is being developed incrementally with explicit security boundaries, testable modules, and no paid-provider dependency by default.

> **Status:** Early development. This is not yet a production-ready agent platform.

## Product objective

Build a persistent, tool-using, multi-agent operating environment that can execute complex projects with the strongest legitimate model capacity available. The quality target is frontier-class task performance; equivalence to any proprietary model is not assumed and must be demonstrated through reproducible benchmarks.

## Hardware and budget target

- Target local PC: approximately 4 GB RAM, Intel Core i3-1005G1 (2 cores / 4 threads), Intel UHD integrated graphics.
- Current disk: 512 GB Netac NVMe SSD, with C: and D: partitions.
- $0-first: no mandatory paid APIs, subscriptions, VPS, or hosted database.
- Heavy inference is remote through explicitly configured, legitimate providers; local services remain memory-conscious.
- Free quotas, credentials, provider availability, and rate limits are respected. Paid routes are disabled unless explicitly enabled.

## Current foundation

- npm workspaces monorepo
- Fastify API with validated environment configuration
- Stateful task orchestration core with bounded parallel agent execution
- Task lifecycle, cancellation, shared context, and event history
- OpenAI-compatible model gateway with free-first routing, retries, timeout, fallback, and circuit breaking
- New provider model catalog discovery for explicitly configured OpenAI-compatible endpoints
- Benchmark-aware model ranking that distinguishes measured scores from provider metadata
- Internal security module with task-scoped capabilities, action-bound single-use approvals, and audit events
- React + Vite frontend shell
- Shared Zod contract package
- GitHub Actions CI

The model gateway, discovery service, and security/approval engine are internal modules. No unauthenticated model or tool-execution endpoints are exposed. Provider discovery does not create credentials, bypass quotas, or prove model intelligence. See [Model Gateway](docs/architecture/MODEL_GATEWAY.md), [Security & Approvals](docs/architecture/SECURITY_APPROVALS.md), and [Autonomous Agent OS Architecture](docs/architecture/AUTONOMOUS_AGENT_OS.md).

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

## Verification

```bash
npm run typecheck
npm test
npm run build
```

## Project principles

1. **Capability first:** pursue the strongest verifiable task performance possible within actual model, budget, and hardware limits.
2. **Approval first:** consequential actions require server-enforced approval.
3. **Least privilege:** tools receive only the capabilities needed for a task.
4. **Isolation:** untrusted skills and tool execution must run outside the API process.
5. **Provider honesty:** free-tier quotas and outages are visible; paid services are never silently selected.
6. **Auditability:** task state, approvals, and tool actions must be recorded.
7. **Evidence of execution:** a capability is complete only after tests and verification support the claim.

## Roadmap

See [Autonomous Agent OS Architecture](docs/architecture/AUTONOMOUS_AGENT_OS.md), [Architecture](docs/architecture/OVERVIEW.md), [Model Gateway](docs/architecture/MODEL_GATEWAY.md), [Security & Approvals](docs/architecture/SECURITY_APPROVALS.md), and [Decision log](docs/decisions/DECISIONS.md).
