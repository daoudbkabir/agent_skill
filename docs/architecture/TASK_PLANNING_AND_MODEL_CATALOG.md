# Task Planning and Model Catalog

## Model catalog

Configure discovery providers with `MODEL_DISCOVERY_PROVIDERS_JSON`. Each provider entry contains an id, HTTPS baseUrl, optional apiKeyEnv (the environment variable name only), tier, enabled flag and priority. Credentials are never stored in the JSON configuration. Discovery calls the OpenAI-compatible `GET /models` endpoint and reports provider metadata as unverified until benchmarked.

- `GET /models/providers` reports configured runtime providers and circuit health.
- `POST /models/discover` queries configured discovery catalogs.
- Discovery is opt-in by configuration; no provider is silently added to runtime routing.
- Paid model routing remains disabled unless separately and explicitly configured in the model gateway.

## Prompt planning

- `POST /tasks/plan` creates a bounded, schema-validated plan only.
- `POST /tasks/from-prompt` creates a queued task from a validated plan.
- Neither endpoint starts execution. The caller must explicitly invoke `POST /tasks/:taskId/run`.
- The planner can create at most six specialist agents and returns acceptance criteria.
- Runtime concurrency is forced to one by prompt-created tasks for the initial 4GB-RAM target.

Planning output is model-generated and must be reviewed. A valid schema proves structure, not factual correctness or task suitability.
