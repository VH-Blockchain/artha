# @arb/amm-math

Pure, exact AMM math: bigint only, no RPC, no floats (golden rule 1). Throws where Solidity reverts.

| Module | Port of | Verified against |
|---|---|---|
| `v2` (`getAmountOut`, `getAmountIn`, `getAmountsOut`) | UniswapV2Library (fee in bps; 30 bps ≡ 997/1000) | 60 vectors from the **deployed UniswapV2Router02** (`test/fixtures/v2-router-vectors.json`) + fast-check properties |
| `TickMath`, `FullMath`, `SqrtPriceMath`, `SwapMath` | v3-core | `@uniswap/v3-sdk`, thousands of random inputs per function |
| `simulateSwap`, `quoteExactInput` | `UniswapV3Pool.swap` loop over fetched tick data | SDK `Pool.getOutputAmount` on random multi-position pools (≈190 full-fill comparisons per run, many crossing ticks) |

**Where we are stricter than the SDK:** v3-core reverts when `mulDiv` overflows uint256 and when a price passes uint160 (`toUint160`). The SDK's unbounded JSBI returns a value instead. We revert, like the chain; tests cover both cases.

**Tick data window:** `V3PoolState` carries the bitmap words that were fetched (`wordRange`). A swap that would walk past them throws `InsufficientTickData` instead of returning a possibly wrong quote. The adapter then widens the window or falls back to QuoterV2 (P2.10).

```bash
pnpm --filter @arb/amm-math test
pnpm --filter @arb/tools gen:v2-vectors --rpc <mainnet-url>   # regenerate router vectors (rarely needed)
```
