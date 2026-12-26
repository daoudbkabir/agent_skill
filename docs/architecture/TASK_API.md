# Task API

The local Fastify API exposes a minimal task lifecycle backed by the durable JSONL repository.

- `POST /tasks` — validate and persist a task.
- `GET /tasks?limit=50` — list recent tasks.
- `GET /tasks/:taskId` — inspect task and agent state.
- `POST /tasks/:taskId/run` — start queued work in the background; returns HTTP 202.
- `POST /tasks/:taskId/cancel` — signal cancellation.

The default bind address is loopback (`127.0.0.1`). Do not change it to a public interface until authentication and private-network access controls are implemented. The API has no user authentication yet and is intended for local development only.

The default model handler uses the configured OpenAI-compatible model gateway. If no eligible provider is configured, execution fails with an explicit provider configuration error; no paid provider is silently enabled. Tests inject a deterministic local handler.


## Execution monitoring

Task records include a durable, append-only event history in each snapshot. The current lifecycle emits task and agent events such as `task.started`, `agent.started`, `agent.completed`, `agent.failed`, `agent.cancelled`, and terminal task events. Agent records expose `startedAt` and `finishedAt`; task records expose `updatedAt` and a monotonically increasing `version`.

The dashboard refreshes task state every 2.5 seconds only while at least one task is running. It reads the existing `GET /tasks?limit=20` response, displays agent completion progress, timestamps, outputs, errors, and the most recent 12 timeline events. Polling stops when no task is running. Manual refresh remains available. This is periodic HTTP polling, not a WebSocket stream, and it does not refresh model discovery or benchmark data on every poll.


## Failed-task retry

`POST /tasks/:taskId/retry` is an explicit retry operation for tasks in the `failed` state. It returns HTTP 202 after re-queuing only agents whose state is `failed`; completed agents and their outputs remain unchanged. Failed-agent errors and execution timestamps are cleared, and durable `task.retry_queued` / `agent.retry_queued` events are appended before execution begins. The route then starts the normal task executor. Queued, running, completed, and cancelled tasks are not retryable through this endpoint.

Retry is not an automatic provider failover and does not bypass provider quotas. The operator must explicitly initiate it from the dashboard or API.

## Agent attempt identity

Every agent handler invocation receives an `idempotencyKey`. The key is persisted before execution and reused when an interrupted running agent is recovered after a process restart. Explicit failed-task retries receive a new key. Tool adapters should pass the key to downstream APIs that support idempotency; the runtime cannot guarantee exactly-once side effects for downstream systems that do not.
