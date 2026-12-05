# Failure drills (P7.6)

**Result: all four drills pass.** Every service recovers on its own, without restarts (except the
deliberately killed worker), and no transaction or detection is lost. The first runs found seven recovery
problems; all of them are fixed and covered by tests (§3).

Run on 2026-12-05 with `pnpm --filter @arb/e2e drills` (`e2e/src/drills.ts`): the real API and worker on the
local DEX fixture chain (31338), with dedicated Postgres 16 and Redis 7 containers and a TCP proxy in front of
the RPC. Raw results: `e2e/.stack-logs/drills.json`.

## 1. Results

| Drill | What was injected | During the outage | Recovered in |
|---|---|---|---|
| RPC outage mid-cycle | Proxy dropped every RPC connection for 30 s while a whale moved the price | `/health` showed the RPC down within 25 ms (overall status stayed `ok`: the API was healthy). The API kept serving the last opportunities (200). The worker logged failed runs and kept going | **1.1 s**: the swap made during the outage was detected 1.1 s after the RPC came back; no restart |
| Worker killed with a pending transaction | Mining paused; a real manual arbitrage was sent and recorded (trade `SUBMITTED`, tx `PENDING`); worker `SIGKILL`ed; the tx mined while no worker ran | The trade stayed `SUBMITTED`; nothing tracked it | **2.5 s** after the new worker started: its boot-time tracker run settled it `CONFIRMED` with a `REALIZED` profit record (P5.17) |
| Redis restart | Redis stopped for 10 s, then started | `/health` reported Redis down; Postgres-backed endpoints kept answering 200 (rate limiting fails open); BullMQ queues paused | **5.1 s** after start: a new swap was detected again (queues reconnected by themselves); no restart |
| Postgres restart (failover window) | Postgres stopped for 15 s while a whale moved the price, then started | `/health` → 503 `degraded`; database-backed endpoints → **503 `DATABASE_UNAVAILABLE`** (retryable); processes stayed up; the engine's detection failed to persist and was retried every 2 s | **0.84 s** after the container was ready: the swap made during the outage was persisted and served (pool reconnected; no restart) |

Baseline (before any drill): an opportunity appears 0.2–1.2 s after the whale's swap is mined.

## 2. How to read the numbers

- The timings are wall clock on a 4-core development machine, which also ran the containers, anvil and the
  drill script. Treat them as an order of magnitude.
- "Recovered" means the end-to-end function works again (a fresh price change becomes a served opportunity,
  or the pending trade is settled), not just that a health probe turned green.
- Redis's own RDB snapshot preserved queue state across the restart. A Redis that loses its data on restart
  also loses scheduled jobs; the worker re-creates its repeatable schedules at boot, so a worker restart
  covers that case.

## 3. Problems the drills found (all fixed)

| # | Found by | Problem | Fix |
|---|---|---|---|
| D1 | RPC outage | After repeated failures the RPC pool benched the only endpoint for its 30 s cool-down and refused every request even after the RPC came back (first run: 89 s to recover) | Half-open breaker: when every endpoint is benched, probe the one whose bench ends soonest; a success un-benches it (`packages/chain/src/rpc-pool.ts`, test "half-open") |
| D2 | RPC outage | The price monitor treated an outage as "provider refuses topic-only `eth_getLogs`" and switched permanently to chunked per-address queries | Only a provider's answer triggers the switch; an exhausted pool (`RpcPoolError`) just fails that run (`apps/worker/src/chains.ts`) |
| D3 | RPC outage | `/health` did not probe local chains configured with `RPC_URLS_<chainId>` | Every chain with `RPC_URLS_<chainId>` is probed (`apps/api/src/health.ts`, test) |
| D4 | Redis restart | The Redis-backed rate limiter made **every** API request fail with 500 while Redis was down | `skipOnError`: rate limiting fails open during a Redis outage; auth and scopes still apply (`apps/api/src/app.ts`) |
| D5 | Postgres restart | Database outages surfaced as 500 `INTERNAL` | Prisma connection errors (P1001/P1002/P1017/P2024) → 503 `DATABASE_UNAVAILABLE` (`app.ts`, test) |
| D6 | Postgres restart | A detection that failed to persist was lost until the next full refresh (up to 60 s): the engine runner had already marked the pools as seen | Pools are committed as seen only after a successful run, and a failed engine run is retried after 2 s (`engine-run.ts`, `index.ts`, test "failed to persist") |
| D7 | Baseline timing | Detection took 20–80 s on a fresh stack: the first price-monitor pass ran before pools were indexed, and the engine waited 60 s to rebuild its cycle index when pools joined. (The fixture pair also lacked Uniswap's `Sync` event, so incremental detection never fired there) | A changed pool set forces a full price refresh; new pools trigger an index rebuild after 5 s instead of 60 s (`minGrowthRebuildIntervalMs`); the fixture pair emits `Sync`/`Swap` like UniswapV2Pair. Detection now takes about 1 s |

## 4. Not drilled here (and why)

- **Postgres primary/replica failover with DNS switch:** infrastructure-specific (Phase 8). The application
  side is what this drill covers: connections drop, the pool reconnects, writes resume, nothing is lost.
- **Multiple RPC providers:** failover between endpoints is unit-tested (`rpc-pool.test.ts`). The drill
  used a single endpoint, the harder case because there is nothing to fail over to.

Re-run before each release, and after any change to the RPC pool, queues, persistence or the tracker.
