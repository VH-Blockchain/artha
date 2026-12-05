import type { Address } from "viem";
import { liquidityUsdOf, spotPriceOf } from "./quote";
import type { PoolState, PriceMap } from "./types";

const ONE_USD = 10n ** 18n;

/**
 * USD prices (1e18 per whole token) derived from pool states alone, with no external price feed.
 * Stables are anchored at $1. Every other token takes its price from the pool, against an
 * already-priced token, where the priced side is worth the most. Passes repeat until nothing
 * changes (USDC→WETH→WBTC). The prices are for display and liquidity filters only; profit is
 * always computed in token units (golden rule 2).
 */
export function derivePrices(
  states: readonly PoolState[],
  stables: readonly Address[],
  maxPasses = 3,
): Map<string, bigint> {
  const prices = new Map<string, bigint>(stables.map((s) => [s.toLowerCase(), ONE_USD]));
  for (let pass = 0; pass < maxPasses; pass++) {
    const best = new Map<string, { depth: bigint; price: bigint }>();
    for (const s of states) {
      const t0 = s.pool.token0.toLowerCase();
      const t1 = s.pool.token1.toLowerCase();
      for (const [base, quote, decB, decQ, baseAddr] of [
        [t0, t1, s.pool.decimals0, s.pool.decimals1, s.pool.token0],
        [t1, t0, s.pool.decimals1, s.pool.decimals0, s.pool.token1],
      ] as const) {
        if (prices.has(base)) continue;
        const pq = prices.get(quote);
        if (pq === undefined) continue;
        // Depth = USD value of the priced side only.
        const depth = liquidityUsdOf(s, new Map([[quote, pq]]));
        if (depth === 0n) continue;
        const r = spotPriceOf(s, baseAddr);
        if (r.den === 0n || r.num === 0n) continue;
        // raw quote per raw base → USD per whole base.
        const price = (r.num * 10n ** BigInt(decB) * pq) / (r.den * 10n ** BigInt(decQ));
        const cur = best.get(base);
        if (!cur || depth > cur.depth) best.set(base, { depth, price });
      }
    }
    if (!best.size) break;
    for (const [t, b] of best) prices.set(t, b.price);
  }
  return prices;
}

export type { PriceMap };
