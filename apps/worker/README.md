# @arb/worker

BullMQ worker (ADR-004). Every queue drains in-flight jobs on SIGTERM, with a 25 s deadline.

| Queue | Schedule | Needs | Does |
|---|---|---|---|
| `maintenance` | every 30 s | `DATABASE_URL` | Expires stale opportunities (P1.9). |
| `pool-indexer` | per chain, every 10 min, plus once at start | `DATABASE_URL`, `RPC_URLS_<chainId>` | P2.13. Discovers pools for the registry tokens on every registry DEX (V2 also scans `PairCreated` logs since the last run), reads their state at one pinned block (head−2), then validates them (factory authenticity, allowlist or token safety, ≥ $50k liquidity). It upserts `Pool` rows, setting `isValidated` (fake pools are dropped), and stores `Token.riskFlags` for tokens it safety-checked. |
| `price-monitor` | per chain, every `max(blockTimeMs, 1 s)` | same | P2.14. Pins the head block. Refetches only the pools that emitted `Sync`/`Swap`/`Mint`/`Burn` since the last processed block, and refetches all of them on the first run, after a gap, and about once a minute. The full refresh also writes a `PoolSnapshot` sample. States go to Redis, and the changed set is published. |

| `engine` | per chain, enqueued by price-monitor after each refresh (one job per block, deduped by id) | same | P3.15. Reads every active pool's state from Redis and re-scores only cycles through pools that changed. Then it runs exact simulation and sizing, gas (fee history plus the L1 data fee on L2s) and on-chain flash-loan fees, and upserts ACTIVE `ESTIMATED` opportunities by `routeKey`. Rows older than `maxAgeBlocks` (≈ 36 s of blocks, at least 3) are expired, and the result is published on `opps:{chainId}`. |

| `execution` | jobs from the API (`POST /arbitrage/execute`, jobId `opportunityId:strategyId`) | `DATABASE_URL`, `RPC_URLS_<chainId>`, operator signer | P5.15. The job is re-simulated from the operator, risk-checked, then signed under the nonce lock. The execution + tx are recorded **before** broadcast; broadcast goes via the private relay when configured. Refusals are recorded with a reason. See `packages/execution/README.md`. |
| `tx-tracker` | per chain, every `max(blockTimeMs, 3 s)`, plus once at boot | same | P5.16/P5.17. Pending txs resolve to CONFIRMED (with REALIZED PnL from the receipt), REVERTED (with a reason; consecutive reverts trip the circuit breaker and pause the strategy) or DROPPED. Budgets are settled, and executions are pushed over WS. Stateless, so a restart resumes. |

A chain runs when its registry entry is `verified` and `RPC_URLS_<chainId>` is set. No other switch is needed. Runs on the same chain never overlap, and a per-block job that fails is not retried, because the next block supersedes it.

### Redis keys

| Key | Value |
|---|---|
| `pool:state:{chainId}:{address}` | `serializePoolState` JSON from `@arb/dex-adapters` (bigints as strings, V3 tick maps as entries). TTL is 600 s; the full refresh renews it. |
| channel `pool:updates:{chainId}` | `{ blockNumber, pools: string[] }` after every refresh. |
| `monitor:last:{chainId}` | Last block that price-monitor processed. |
| `indexer:cursor:{chainId}` | Last block that pool-indexer scanned for `PairCreated`. |
| channel `opps:{chainId}` | `{ blockNumber, upserted: id[], created: id[], expired: id[] }` after each engine run that changed something (the API's WS gateway turns it into `opportunity.new/.update/.expired`). |

### Operator key

Automated execution signs with the platform operator key: `OPERATOR_KEY_SOURCE=env-dev-only` + `OPERATOR_PRIVATE_KEY` in dev/test, KMS in Phase 8. Without a signer, the worker refuses jobs with `NO_OPERATOR_KEY`. Rotation: [docs/runbooks/operator-key-rotation.md](../../docs/runbooks/operator-key-rotation.md).

### Commands

- `pnpm --filter @arb/worker dev`: worker with reload.
- `FORK_RPC_URL=… DATABASE_URL=… REDIS_URL=… pnpm --filter @arb/worker test:fork`: the Phase 5 DoD. An automated strategy on an anvil mainnet fork; every limit is refused before signing, then a real execution confirms and records REALIZED PnL from the receipt.
- `pnpm --filter @arb/worker jobs:once`: runs pool-indexer once, then price-monitor three times, for each enabled chain, and prints the results (setup check, no BullMQ). Example: `RPC_URLS_1=https://ethereum-rpc.publicnode.com pnpm --filter @arb/worker jobs:once`.
