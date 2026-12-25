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
