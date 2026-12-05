# Performance

Measured numbers, with how to reproduce them. Update this file when an optimization lands or a budget changes.

## Engine search (Phase 3)

**Budget:** stage-1 candidate search over 2,000 pools must take < 200 ms per block (BUILD_PLAN Phase 3).

**Reproduce:** `pnpm --filter @arb/engine bench` (`packages/engine/src/bench.test.ts`, which is also part of `pnpm test`; it fails if a budget is broken).

**Market used:** a synthetic, hub-heavy V2 market, deterministic (seeded PRNG). It has 2,000 pools and 400 tokens plus 4 base tokens. About 70% of pools pair a token with a base token; the rest pair base/base or two tokens. Prices are consistent apart from ±1% noise. After the 6-pools-per-pair limit (P3.6), 1,878 pools remain. Each "block" changes 100 pools (5%) by up to ±0.5%. Settings: `maxDepth` 3, threshold 1 bp, up to 50 candidates per block.

| Measurement (2026-12-04, Intel i5-6400T 2.2 GHz, 4 cores, Node 24) | Result |
|---|---|
| Cycles indexed (depth ≤ 3, deduped) | 29,754 |
| Index build: graph + structural cycle enumeration (only when the pool set changes, at most once per minute) | ~0.8 s |
| **Incremental stage-1 search per block** (re-weight changed pools, re-score affected cycles) | **median 2.1–2.3 ms**, max 15 ms |
| Full stage-1 search (all cycles) | 4.6 ms |
| Whole `ArbEngine.evaluate`: pool selection, search, then exact bigint simulation and sizing of 50 candidates, profit, risk and ranking | 80–84 ms |

**Why it is fast:**
- Cycles are enumerated once per pool set, and every pool maps to the cycles that use it.
- Per block, only edges of changed pools are re-weighted, and only their cycles are re-scored (P3.5). Scoring a cycle is 2–4 float additions.
- Exact simulation, the expensive part, runs only on at most `maxCandidatesPerBlock` candidates (P3.6).
- If enumeration would exceed `maxCachedCycles` (250k), the engine falls back to the weight-pruned DFS (`findCycles`).

## Fork scenario (Phase 3 DoD)

`FORK_RPC_URL=… pnpm --filter @arb/engine test:fork` (anvil mainnet fork at head−2, 2026-12-04, block 26,557,120):

- **Setup:** a whale sold 15% of SushiSwap WETH/USDC's WETH reserve for USDC.
- **Engine run:** 29 pools, 1,008 cycles; stage 1 took 12 ms, and the whole evaluation took 465 ms (V3 pools, exact tick-by-tick simulation).
- **Best route:** WETH → USDC on Uniswap V3 (0.05%), then USDC → WETH on SushiSwap. Optimal size 8.707 WETH; estimated net profit 1.305 WETH, after gas at the fork's real base fee and user funding.
- **Execution:** the route ran hop by hop through the deployed routers on the fork, and the realized output equalled the estimate to the wei.
- **Measured router gas (minus 21k intrinsic) vs engine per-hop estimates:**

  | Hop | Measured | Engine estimate |
  |---|---|---|
  | V3 | 146,285 | 135,000 |
  | V2 | 107,757 | 90,000 |

  The engine numbers are provisional until P4.12 measures the executor.

## Contract gas (Phase 4, P4.12)

Measured on a mainnet fork with cold storage (`forge test --isolate`, `contracts/test-foundry/fork/ForkArb.t.sol`, 2026-12-04):

| Route | Gas (excl. 21k intrinsic) | Budget (test fails above) |
|---|---|---|
| 2 × V2 (SushiSwap → Uniswap V2), internal funds | 229,313 | 260,000 |
| V2 + V3 0.05% (SushiSwap → Uniswap V3), internal funds | 231,268 | 280,000 |
| Balancer flash-loan overhead | +96,269 | +120,000 |
| Aave V3 flash-loan overhead | +166,328 | +200,000 |

The engine's gas model is overhead 85k (including intrinsic and calldata), V2 hop 90k, V3 hop 100k + 25k per tick crossed, Balancer +100k, Aave +180k. The same test asserts the model never falls below these measurements. End-to-end (engine route → `ArbExecutor` with a Balancer flash loan on an anvil fork), `executeArb` used 354k gas against a model of 375k.

`contracts/.gas-snapshot` holds the unit and security suites, checked in CI with ±2% (`pnpm --filter @arb/contracts gas:check`).

## Contract gas pass (P7.7)

Baseline: custom errors everywhere, `ReentrancyGuardTransient`, transient storage for the flash-loan context,
packed operator limits, optimizer at 10,000 runs, compiler-unchecked loop increments (solc ≥ 0.8.22).
Changes in this pass (`contracts/src/ArbExecutor.sol`):

1. **Calldata hop loop.** Wallet- and executor-funded trades iterate the route in calldata instead of copying
   the whole `Route` (hops with dynamic `bytes`) into memory first.
2. **One allowlist read per hop.** Every hop's `tokenIn` must equal the previous `tokenOut`, so checking
   the start token once plus each `tokenOut` covers every token (it was two storage reads per hop).
3. **Encode the route once on the flash path.** The ABI-encoded route that travels through the lender
   callback is hashed there and reused for `ArbExecuted`, instead of encoding the route a second time.

Measured with `forge snapshot`. Both columns use the new mocks, so only the executor changed. These are whole-test
figures, including setup:

| Test (path exercised) | Before | After | Δ |
|---|---|---|---|
| `test_flashBalancerAndAave` (2 flash-funded trades) | 467,654 | 463,992 | −3,662 (−0.78%) |
| `test_internalEmitsAndKeepsProfit` (executor-funded) | 194,211 | 193,905 | −306 (−0.16%) |
| `test_userModeReturnsEverythingToCaller` (wallet-funded) | 205,016 | 204,709 | −307 (−0.15%) |
| `test_triangle` (3 hops) | 259,656 | 259,253 | −403 (−0.16%) |
| `test_operatorLimits` (several operator trades) | 685,672 | 680,072 | −5,600 (−0.82%) |
| `test_validationReverts` (route validation) | 440,112 | 436,037 | −4,075 (−0.93%) |

Per trade that is roughly **−1.8k gas for a flash-funded trade** (the default) and −0.3k to −0.5k for
wallet- or executor-funded trades. Swaps and token transfers dominate the cost.

Considered and **not** done, because they would weaken a security property:

- **Paying the pool directly from the executor** (skipping the adapter's second transfer): the adapter
  boundary keeps the executor generic and lets each adapter verify its pool (ADR-008).
- **Trusting the adapter's returned amount** instead of measuring balances: the measured delta is what makes
  fee-on-transfer tokens and lying adapters harmless.
- **Dropping the CREATE2 pool recomputation:** it is the fake-pool defense.

All suites re-run afterwards: forge (27 tests, invariants and fuzz), Hardhat (15), coverage 100% lines, slither
0 high/medium, the regenerated `.gas-snapshot` (CI gate ±2%), and the E2E.
