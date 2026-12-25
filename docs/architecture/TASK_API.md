# Task API

The local Fastify API exposes a minimal task lifecycle backed by the durable JSONL repository.

- `POST /tasks` — validate and persist a task.
- `GET /tasks?limit=50` — list recent tasks.
- `GET /tasks/:taskId` — inspect task and agent state.
- `POST /tasks/:taskId/run` — start queued work in the background; returns HTTP 202.
- `POST /tasks/:taskId/cancel` — signal cancellation.

The default bind address is loopback (`127.0.0.1`). Do not change it to a public interface until authentication and private-network access controls are implemented. The API has no user authentication yet and is intended for local development only.

The default model handler uses the configured OpenAI-compatible model gateway. If no eligible provider is configured, execution fails with an explicit provider configuration error; no paid provider is silently enabled. Tests inject a deterministic local handler.
