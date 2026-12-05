# @arb/execution

Service layer shared by the API and the worker (Phase 5D): everything that touches chain + DB + Redis to price, guard, submit and settle a trade. Apps never import each other; they import this.

| Module | Task | What |
|---|---|---|
| `simulation.ts` (`simulateOpportunity`, `opportunityPrices`) | P5.6 | Re-read the route's pools at a pinned latest block, re-simulate exactly, price gas + L1 fee, funding options, and `eth_call` the real `executeArb` from the sender. Manual: the user's wallet. Automated: the operator, while the executor must be owned by the user. |
| `risk.ts` (`RiskManagementService`) | P5.14 | Kill switches (global + user), strategy state/mode, allowed networks/tokens/DEXes, max trade size, slippage, min net profit (USD, exact decimals), max gas price, a circuit breaker (N consecutive reverts, default 3), and daily budgets. |
| `signer.ts` (`operatorSignerFromEnv`) | P5.15 | Platform operator key (ADR-010): `env-dev-only` + `OPERATOR_PRIVATE_KEY` in dev/test; KMS in Phase 8 (no plaintext key in staging/production; config refuses it). |
| `nonce.ts` (`NonceManager`) | P5.15 | Per (chain, operator) Redis lock; next nonce = max(on-chain pending, last handed out + 1); advances only when sign + record + broadcast succeed. |
| `execute.ts` (`runExecution`) | P5.15, P5.17 | The automated job (see below). |
| `tracker.ts` (`trackChain`) | P5.16, P5.17 | Receipts → CONFIRMED (decode `ArbExecuted`, REALIZED PnL) / REVERTED (reason, circuit breaker) / DROPPED (nonce reused or never mined), settle the risk reservation, push WS updates and notifications. |
| `killswitch.ts`, `events.ts`, `chains.ts` | D11, P5.11, P5.13 | Shared kill-switch state, the `ws:{channel}` publisher + notifications, and per-chain access (RPC pool, adapters, fee quote, L1 fee, flash fees, private relay, confirmations). |

### Daily budgets

The budgets run per UTC day in Redis, are atomic (a single Lua script) and are shared by every worker:

- **Gas per strategy:** `maxGasSpendDaily`, in wei.
- **USD per user:** `dailySpendLimitUsd`, the gas cost in USD across all of the user's strategies.

The lifecycle of one trade's budget:

1. **Reserve:** a check reserves the worst case (`gasLimit × maxFeePerGas + L1 fee`).
2. **Settle:** the tracker replaces the reservation with the actual cost from the receipt.
3. **Release:** if the tx never lands, the reservation is released.

When a counter is missing (for example after a Redis restart), it is seeded from Postgres, so limits can't reset. Counters are stored in gwei and micro-USD, which keeps them exact in Lua. "Unlimited" budgets (`maxUint256`) clamp.

### Automated job (`runExecution`)

1. **Idempotency:** one execution per (opportunity, strategy). A re-delivered job returns `duplicate`.
2. **Strategy, executor and operator checks:** the strategy must be the job's user's, with an executor, and never `USER` funding. On-chain, the executor's `operator()` must be our signer, `operatorExpiry` must be in the future, and the executor must not be paused.
3. **Re-simulation** at the latest block, from the operator. If the `eth_call` reverts (for example the executor's own `LimitExceeded`), the job is refused.
4. **Risk check**, which reserves the budget.
5. **Signing and recording:** under the nonce lock, sign (EIP-1559), then write the execution + tx row **before** broadcasting. Broadcast goes through `PRIVATE_RELAY_URL_<chainId>` (ADR-013) when set, otherwise the public RPC.
6. **Broadcast failure:** the execution becomes FAILED and the tx DROPPED, the reservation is released, and the nonce does not advance.

Every refusal is recorded as a FAILED execution with `code: reason` and pushed on `executions:{userId}`.

### Recovery (P5.17)

- **Tracker:** stateless. Every run reloads `PENDING` transactions from Postgres, and the worker runs it once at boot.
- **Reservations:** stored per tx hash in Redis, so a restarted tracker still settles them.
- **Crash after the row is written but before broadcast:** the tx is unknown to the node and its nonce is unused, so it is `DROPPED` once older than 10 minutes.
- **Crash after broadcast:** resolved normally from the receipt.

### Tests

- `src/execution.integration.test.ts` (Postgres + Redis, scripted chain). It covers:
  - every risk limit;
  - budgets: reserve, settle, release and seeding;
  - the circuit breaker;
  - nonce serialization, resync and no advance on failure;
  - the happy path from job to REALIZED PnL;
  - idempotency, operator, expiry and pause refusals, and on-chain limit reverts;
  - broadcast RPC failure;
  - three reverts pausing the strategy;
  - crash/restart recovery (a mined tx and a never-broadcast tx).
- `apps/worker/test/fork/automated.fork.test.ts` (DoD) runs the same pipeline on a mainnet fork with the real contracts and engine.
