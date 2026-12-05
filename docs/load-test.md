# Load test (P7.8)

**Target:** 500 concurrent WebSocket clients and 100 HTTP requests/s against the API.
**Result: met.** Every threshold passed, with no failed requests and no dropped sockets.

Run on 2026-12-05 with `pnpm --filter @arb/e2e load` (k6 v0.54), on one 4-core development machine. The API,
worker, Postgres, Redis, anvil and k6 itself all shared that machine, so these are conservative numbers.

## Setup

- The real API (Fastify) and worker on the local DEX fixture chain (31338), started by `e2e/src/stack.ts`.
- A whale swaps on SushiSwap every 3 s for the whole run, alternating direction, so the engine keeps creating
  and refreshing opportunities and the WebSocket fan-out carries real `opportunity.*` events.
- `RATE_LIMIT_MAX` is raised for the run: every k6 client comes from one IP, and the test measures capacity,
  not throttling. Rate limiting itself is covered by `api.integration.test.ts` (429 with `RATE_LIMITED`).

Scenarios (`e2e/load/api-ws.k6.js`):

| Scenario | Shape |
|---|---|
| `websockets` | Ramp to 500 sockets in 15 s, hold 60 s. Each subscribes to `opportunities:31338` + `system` and pings every 25 s |
| `http` | Constant arrival rate of 100 req/s for 60 s (starting once the sockets are up), random mix of `/opportunities` (2 shapes), `/networks`, `/tokens`, `/pools`, `/health` |

## Results

| Metric | Value | Threshold |
|---|---|---|
| HTTP requests | 6,000 in 60 s (100/s) | — |
| HTTP failures | **0 %** (0 / 6,000) | < 1 % ✅ |
| HTTP latency avg / median | 7.3 ms / 3.7 ms | — |
| HTTP latency p90 / p95 | 18.5 ms / **23.9 ms** | p95 < 300 ms ✅ |
| HTTP latency max | 173 ms | p99 < 800 ms ✅ |
| WS connect avg / p95 | 2.7 ms / **5.9 ms** | p95 < 1 s ✅ |
| WS sockets held | 500 concurrent for 60 s (1,000 sessions over the run) | — |
| WS messages delivered | 9,199 (5,074 `opportunity.*` events, ≈ 56/s across clients) | — |
| WS subscribe acknowledgement | avg 0.6 ms, max 18 ms | — |
| Checks | 100 % (6,500 / 6,500) | > 99 % ✅ |

The "interrupted iterations" in k6's output are the second WebSocket sessions cut by the ramp-down at the end
of the run. They are not failures.

## Notes and limits

- The API was a single process. Production runs several replicas behind a load balancer. WebSocket fan-out
  between replicas goes through Redis pub/sub (P5.13), so capacity scales horizontally.
- Postgres read latency dominates `/opportunities`. The p95 stays well under the threshold at 100 req/s;
  heavier analytics endpoints were not part of this mix (they are per-user and rate-limited).
- Re-run before each release. The JSON summary lands in `e2e/.stack-logs/k6-summary.json`.
