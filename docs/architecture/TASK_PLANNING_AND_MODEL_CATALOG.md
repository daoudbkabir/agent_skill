# Task Planning and Model Catalog

## Model catalog

Configure discovery providers with `MODEL_DISCOVERY_PROVIDERS_JSON`. Each provider entry contains an id, HTTPS baseUrl, optional apiKeyEnv (the environment variable name only), tier, enabled flag and priority. Credentials are never stored in the JSON configuration. Discovery calls the OpenAI-compatible `GET /models` endpoint and reports provider metadata as unverified until benchmarked.

- `GET /models/providers` reports configured runtime providers and circuit health.
- `POST /models/discover` queries configured discovery catalogs.
- Discovery is opt-in by configuration; no provider is silently added to the static gateway configuration.
- `GET /models/catalog` returns the discovered catalog (cached for five minutes; `?refresh=true` forces a refresh).
- `POST /models/chat` selects a discovered model and invokes it through the existing gateway safety controls. The initial selector uses provider metadata only and reports `selection.basis`; it is not a quality benchmark.
- A provider must be explicitly listed in `MODEL_DISCOVERY_PROVIDERS_JSON`. The router does not discover arbitrary internet endpoints.
- Paid models are excluded unless `MODEL_GATEWAY_ALLOW_PAID=true` is explicitly set. A provider's reported non-zero price overrides its configured free tier.

## Deterministic model benchmark

- `POST /models/benchmark` accepts one configured `providerId` and discovered `modelId`, then runs a fixed, sequential smoke suite (six cases across reasoning, coding, writing and analysis).
- Each case is capped at 512 output tokens and uses the configured gateway timeout, retry and circuit-breaker limits. The endpoint is explicit; model discovery does not automatically trigger inference or incur provider usage.
- `GET /models/benchmarks` returns the latest persisted profiles.
- Results are stored in `DATA_DIR/model-benchmarks.jsonl`; each profile is versioned (`baseline-v1`) and includes a task-type score and evaluation timestamp. Appends are fsynced.
- The suite uses deterministic output checks plus latency. It does not call a second model as an LLM judge, and it is not a universal intelligence ranking. Exact phrase checks can penalize semantically correct alternative wording; use scores as a repeatable baseline, not as a guarantee.
- The router loads persisted profiles and prefers a measured profile for the requested task type over metadata-only candidates. Profiles are version-specific; benchmark versions must not be compared as if they were identical.
- Paid models cannot be benchmarked unless paid use is explicitly enabled.

## Prompt planning

- `POST /tasks/plan` creates a bounded, schema-validated plan only.
- `POST /tasks/from-prompt` creates a queued task from a validated plan.
- Neither endpoint starts execution. The caller must explicitly invoke `POST /tasks/:taskId/run`.
- The planner can create at most six specialist agents and returns acceptance criteria.
- Runtime concurrency is forced to one by prompt-created tasks for the initial 4GB-RAM target.

Planning output is model-generated and must be reviewed. A valid schema proves structure, not factual correctness or task suitability.
