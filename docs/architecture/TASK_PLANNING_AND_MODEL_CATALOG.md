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


## Provider failure handling and fallback

Discovered-model routing tries eligible models in benchmark/metadata order and falls through to the next eligible candidate after a provider failure. The paid-provider policy is applied before attempts; paid candidates remain excluded unless `MODEL_GATEWAY_ALLOW_PAID=true`.

- HTTP 429 is treated as a quota/rate-limit signal: the same provider is not retried immediately; routing moves to the next eligible provider.
- Timeouts, network failures, HTTP 408/409 and HTTP 5xx responses may use the configured bounded per-provider retry count before fallback.
- Provider failures increment an in-memory circuit counter. At the configured threshold, the provider is skipped until the cooldown expires; a successful request resets its health state.
- `GET /models/routing/health` reports consecutive failures, circuit cooldown and the latest sanitized error for each configured discovery provider.
- Successful routing responses include attempted provider IDs and a fallback count. Failed requests return an unavailable response; provider credentials are never returned.
- Circuit state is process-local and resets on API restart. It is a resilience aid, not a durable quota ledger or a guarantee that a provider's free quota is available.
- Fallback does not bypass provider terms, authentication, quotas or paid access restrictions. No credentials are created or rotated automatically.


## Task audit trail and execution metadata

- Every task lifecycle and agent lifecycle event is retained in the task record and persisted with the existing append-only JSONL snapshot journal. The journal fsyncs each acknowledged task mutation; the audit endpoint reads the persisted event sequence.
- `GET /tasks/:taskId/audit` returns the task ID and ordered event records without returning the task prompt, agent instructions, shared context, or generated outputs.
- Agent start, completion, failure and cancellation events carry the stable attempt ID and elapsed execution time where available. Explicit retries receive a new attempt ID; restart recovery reuses the existing logical attempt ID.
- Successful model-backed agents record selected provider ID, model ID, unique provider attempts, fallback count, latency and provider-reported token usage when the upstream response includes it. Missing usage is omitted, never estimated.
- Audit events never contain provider credentials, prompts, agent instructions, generated outputs or raw request/response bodies. Failure events use generic messages; bounded diagnostic errors remain on the task state response, not the audit endpoint.
- This is an operational audit trail, not a tamper-proof compliance ledger: task snapshots are append-only journal entries, but the API process and local data directory remain within the same trust boundary. The journal is single-process and must not be shared by multiple API replicas.


## Task cancellation and restart recovery

- `POST /tasks/:taskId/cancel` aborts the task's shared `AbortSignal`. The API waits for active workers to settle and persist their agent/task terminal states before returning, so the response does not report a stale `running` state.
- Cancellation is cooperative: agent handlers and downstream providers must honor the supplied `AbortSignal`. A handler that ignores cancellation can delay the cancellation response until that handler settles; the orchestrator does not claim it can forcibly terminate arbitrary provider work.
- A queued task cancelled before execution is durably marked `cancelled`; a later run request is rejected.
- The execution controller is registered synchronously when execution is requested. The durable queued-to-running transition checks the current state and cancellation signal, preventing a concurrent cancel request from being overwritten by a late start transition.
- On process restart, a task persisted as running is recovered to queued; interrupted running agents return to pending while completed outputs remain preserved. The next explicit run resumes pending work and reuses the interrupted attempt's idempotency key.
- Recovery and the JSONL journal are single-process only. They do not provide cross-process locking or exactly-once external side effects.
