# Durable Task Runtime

The local MVP uses an append-only JSON Lines journal instead of a separate database server. This avoids a native database dependency and is suitable for a single API process on low-memory Windows/Linux machines.

- Each task mutation is validated and appended as a complete versioned snapshot.
- The journal is fsynced before the mutation is acknowledged.
- Startup replays the latest snapshot per task.
- A torn final append is ignored; corruption in committed history fails closed.
- Tasks interrupted in the running state are re-queued.
- Completed agent outputs are retained; the orchestrator skips completed agents when resuming.
- The journal is single-process only. Do not point multiple API instances at the same file.
- JSONL compaction and multi-process locking are future hardening work; monitor journal size.

Default location should be under the user data directory, not inside the source checkout.

## Agent attempt idempotency

Each agent execution attempt receives a UUID idempotency key that is persisted before the handler is called. If the process stops while an agent is running, recovery retains that key and passes it to the handler again. A deliberate failed-task retry clears the old key so the new attempt receives a fresh one. Existing journal records remain readable because the field is optional for older snapshots.

Handlers that invoke side-effecting tools must forward this key to downstream systems that support idempotency. This is a deduplication contract, not an exactly-once guarantee: downstream systems without idempotency support may still perform a side effect more than once if a process stops after the side effect but before the completion snapshot is committed. The current model handler does not yet expose arbitrary side-effecting tools.
