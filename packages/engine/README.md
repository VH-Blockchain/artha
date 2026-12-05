# @arb/engine

Turns pool states into ranked, exactly simulated, net-profit opportunities (Phase 3). The package is pure: no database and no RPC. The worker supplies states, prices, gas and flash-loan fees, and persists the results.

| Module | Task | What |
|---|---|---|
| `graph.ts` (`TokenGraph`, `selectPools`) | P3.1, P3.2, P3.6 | Tokens are nodes, and each pool adds two directed edges weighted `−ln(rate·(1−fee))`. Weights are **floats used for ranking only** (ADR-012). The graph is updated incrementally per pool. Pool selection applies the allowlist, the minimum liquidity, and the deepest N pools per pair. |
| `cycles.ts` (`CycleIndex`, `findCycles`, `cycleKey`) | P3.3–P3.5 | Cycles from the base tokens: 2 hops (simple), 3 (triangular), 4 (multi-hop). They are enumerated once per pool set and indexed by pool, and per block only cycles through changed pools are re-scored. `findCycles` is the weight-pruned DFS fallback. `cycleKey` is rotation-invariant, which drives dedupe. |
| `simulate.ts` (`simulateRoute`) | P3.7 | Exact bigint per-hop output through the adapters' `quote()`. Also reports the hop fee, price impact, ticks crossed, gas, and the V3 tick-window margin. |
| `optimize.ts` (`sizeRoute`, `optimalTwoV2`, `ternaryMax`) | P3.8 | Closed form for 2×V2, integer ternary search otherwise. The size is bounded by min/max trade (converted from USD) and the first hop's liquidity. |
| `flash.ts` | P3.9 | Balancer (mulUp, 18-decimal fee) and Aave (bps, half-up) fees reproduced exactly; picks the cheapest provider by fee plus overhead gas. The user-funded alternative is always computed too. |
| `profit/` (`calculateProfit`, `breakdownJson`) | P3.10 | The auditable breakdown of BUILD_PLAN P3.10. **bigint only, and CI enforces it with no escape hatch.** Costs round up. |
| `risk.ts` (`scoreRisk`) | P3.11 | 0–100 with a reason per point: hops, thinnest pool, price impact, token flags, pool age, staleness, volatility, V3 window margin. |
| `staleness.ts` | P3.12 | `isStale`, `minValidBlock`, `expiresAt`. |
| `rank.ts` | P3.13 | Net profit in USD (desc), then risk, then hops; equivalent routes deduped. |
| `simulation-service.ts` | P3.14 | `eth_call` + `estimateGas` of `executeArb` with the generated ABI from `@arb/contracts-sdk`. Decodes reverts from the executor, adapters and flash modules, plus `Error`/`Panic`. |
| `engine.ts` (`ArbEngine`) | P3.1–P3.13 | The per-block pipeline. The index rebuild is rate-limited (`minRebuildIntervalMs`). |

The worker side of P3.15 (the queue, persistence and the `opps:{chainId}` channel) is described in `apps/worker/README.md`.

### Tests

- `pnpm --filter @arb/engine test`: unit tests. They cover the hand-computed profit example, the closed form vs brute force and ternary search, planted and fair cycles, incremental re-scoring, risk, ranking, flash fees and revert decoding, plus the 2,000-pool benchmark. Numbers are in [docs/performance.md](../../docs/performance.md).
- `FORK_RPC_URL=… pnpm --filter @arb/engine test:fork`: the controlled-liquidity test on an anvil fork. A whale dump on SushiSwap must be detected. Executing the engine's route through the real routers must return exactly the estimated output. Then our contracts (from `contracts/out`) are deployed, the route is encoded with the adapters, simulated with `SimulationService`, and executed via `ArbExecutor` with a Balancer flash loan. The realized profit must equal the estimate to the wei, and real gas must be ≤ the engine's model.

### Known limits

- Real mainnet opportunities are rare and taken fast by MEV searchers. The engine reporting nothing is correct behavior.
- Sizing maximizes gross profit. Gas is constant except for V3 tick crossings, and the flash fee is proportional; both are then applied to the chosen size.
- Hop gas, executor overhead and flash overhead are calibrated on a mainnet fork (P4.12; `contracts/README.md`). The fork test fails if the model ever falls below the measured gas.
