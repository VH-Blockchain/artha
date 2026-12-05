# ADR-004: BullMQ (Redis) for background workers

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-BE-05, REQ-BE-06

## Context

Pool indexing, per-block price monitoring, engine runs, automated execution and tx tracking are long-running. They must survive restarts and must not block the API.

## Decision

Run them in a separate `apps/worker` process (it can be split into several containers per queue) using **BullMQ** queues on Redis:
`pool-indexer`, `price-monitor`, `engine`, `execution`, `tx-tracker`.
Jobs are idempotent (deterministic `jobId`), use exponential backoff, and shut down gracefully on SIGTERM. Hot state (latest pool states, opportunity pub/sub, nonce locks, daily-spend counters) also lives in Redis.

## Alternatives considered

| Option | Why not chosen |
|---|---|
| Kafka / RabbitMQ | Extra infra; Redis is already required |
| pg-boss (Postgres queue) | Fine for low volume; per-block cadence and pub/sub favor Redis |
| In-process timers | No retries or recovery; violates REQ-BE-05 |

## Consequences

- **Positive:** Retries, delayed jobs and an inspectable queue state.
- **Negative:** Redis becomes critical. It needs persistence (AOF) and monitoring.
- **Follow-ups:** P1.9, P5.15–P5.17.
