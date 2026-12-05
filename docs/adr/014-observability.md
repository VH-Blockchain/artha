# ADR-014: Observability — pino logs, OpenTelemetry traces, Prometheus/Grafana

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-BE-05, REQ-API-03, REQ-OPS-03, REQ-PRF-05

## Decision

- **Logs:** pino JSON to stdout, with correlation fields `requestId`, `userId`, `chainId`, `opportunityId`, `executionId` and `txHash`. Secrets are redacted via pino `redact` paths (keys, auth headers, cookies).
- **Traces:** OpenTelemetry SDK in api and worker. Spans run from detection through simulation, submission and receipt.
- **Metrics:** Prometheus (`prom-client`): RPC latency/errors per endpoint, opportunities per block, simulation latency, tx success/revert rate, realized PnL, queue depth and worker heartbeats. Grafana dashboards are kept in `infra/monitoring/`.
- **Audit:** state-changing actions are written to the `AuditLog` table. This is separate from operational logs.

## Consequences

- **Positive:** Every financial number can be traced back to its inputs. Incidents can be diagnosed.
- **Negative:** More containers locally. Monitoring stays in an optional compose profile.
- **Follow-ups:** P1.8, P5.12, P8.4, P8.5.
