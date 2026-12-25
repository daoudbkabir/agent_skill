# Autonomous Agent OS — Capability Architecture

**Status:** Implementation target for the existing Agent Skill Platform foundation. This document does not claim production readiness.

## Product objective

Build a persistent, tool-using, multi-agent operating environment that can execute complex projects with the strongest legitimate model capacity available to the operator. The quality target is frontier-class task performance; equivalence to any named proprietary model is not assumed and must be demonstrated through reproducible benchmarks.

## Fixed constraints

- Current PC: approximately 4 GB RAM, Intel Core i3-1005G1 (2 cores / 4 threads), Intel UHD integrated graphics.
- Current disk: 512 GB Netac NVMe SSD, 476.94 GB reported by Windows, split into C: and D:.
- Budget: $0-first; no mandatory paid APIs, subscriptions, VPS, or hosted database.
- Execution: local Windows controller with optional legitimate free cloud model providers.
- The local machine cannot host large frontier models. Heavy inference is remote; local services must be memory-conscious.
- Free provider quotas, credentials, availability, and rate limits are real constraints. The system must never bypass them or silently select paid routes.

## Architecture

### 1. Control plane (local)

- Lightweight API and web dashboard.
- Task/project state machine and durable task repository.
- Master orchestrator with bounded concurrency and resumable checkpoints.
- Agent registry and specialist role definitions.
- Model router, provider health, usage/quota accounting, and fallback.
- Capability grants, action-bound approvals, and append-only audit history.
- Workspace-scoped filesystem and tool broker.

### 2. Intelligence plane (provider-neutral)

- Discover model catalogs from explicitly configured, legitimate provider endpoints.
- Normalize model IDs, context windows, supported parameters, modalities, and provider-reported pricing.
- Keep provider credentials in environment/secret storage; never return them to the browser or logs.
- Exclude paid models by default. If provider metadata reports non-zero pricing, treat the model as paid even if the provider was configured as free.
- Maintain benchmark profiles by task class (reasoning, coding, research, tool use, long-context, instruction following).
- Route by measured benchmark score, capability fit, context requirements, health, quota, and cost policy.
- Treat unbenchmarked models as unverified; do not invent quality scores from model names or marketing claims.
- When all free providers are unavailable or exhausted, pause/queue the task and explain why.

### 3. Agent execution plane

- Master orchestrator decomposes goals into a dependency graph.
- Planner creates verifiable work units and acceptance criteria.
- Specialist agents execute research, coding, data, browser, and writing tasks.
- Reviewer checks evidence, tests, citations, and requirement coverage.
- Recovery manager resumes from durable checkpoints after interruption.
- Initial concurrency is 1 worker on the 4 GB machine; allow bounded increases only after measured memory checks.

### 4. Memory and project continuity

- Separate durable project facts, decisions, user preferences, task state, and transient run context.
- Use SQLite in WAL mode for the single-machine MVP; avoid PostgreSQL/Redis until there is a demonstrated need.
- Store checkpoints and artifact references, not huge prompt transcripts by default.
- Provide explicit retention and export controls.

### 5. Tools and safety

- Tool calls are capability-scoped and task-scoped.
- Destructive or externally consequential actions require server-enforced, action-bound, single-use approval.
- Browser sessions and command execution run in restricted workers, not the API process.
- Do not expose the dashboard directly to the public internet; remote access must use a private authenticated network.
- Treat model output, downloaded skills, repository content, and browser pages as untrusted input.

## Model capability discovery and evaluation

The first implementation adds an OpenAI-compatible `GET /models` catalog discovery service. It discovers model identifiers and provider-reported metadata for explicitly configured providers. It does not discover or create API credentials.

Model ranking must distinguish:
- **Benchmark-backed:** measured on this platform's versioned task suite.
- **Metadata-only:** ordered by provider priority and reported context/metadata, not claimed to be more intelligent.
- **Unavailable:** provider timeout, quota, auth failure, or catalog failure.

A later evaluation runner must run fixed, reproducible task suites and record score, latency, token usage, success criteria, and benchmark version. Model names alone are never used as proof of intelligence.

## Delivery sequence

1. **Foundation and capability discovery:** branch, architecture contract, provider catalog discovery, safe free/paid classification, and tests.
2. **Durable runtime:** SQLite persistence for tasks, events, approvals, capability grants, and checkpoints.
3. **Orchestration quality:** dependency-aware planning, bounded worker pools, retry budgets, cancellation, and recovery.
4. **Model evaluation and routing:** task-class benchmark runner, capability profiles, context-aware routing, quotas, and fallback.
5. **Tool execution:** isolated browser/filesystem/terminal workers, workspace boundaries, and approval enforcement.
6. **Dashboard:** project/task views, model catalog, provider health, approvals, run traces, and memory controls.
7. **Remote access:** private authenticated networking and safe device access.
8. **Reliability and release:** end-to-end tests, security review, resource profiling on 4 GB RAM, backup/restore, and documented setup.

## Definition of done

A capability is complete only when:
- implementation exists in the repository;
- automated tests cover success, failure, and security-relevant edge cases;
- typecheck and build pass;
- behavior is exercised through the real API when applicable;
- memory use is measured on the target machine before enabling parallel execution;
- documentation distinguishes verified behavior from planned work.
