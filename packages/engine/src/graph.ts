import type { Address } from "viem";
import { spotPriceOf, type PoolMeta, type PoolState } from "@arb/dex-adapters";

/**
 * TokenGraph (P3.1/P3.2). Nodes are tokens and directed edges are (pool, tokenIn→tokenOut). Each
 * edge has a weight w = −ln(marginal rate × (1 − fee)), so a cycle with Σw < 0 has a marginal
 * product > 1.
 *
 * Weights are floats used for CANDIDATE SEARCH ONLY (ADR-012). They are never persisted, returned
 * or used in a profit number: every amount is re-simulated with exact bigint math (simulate.ts).
 */
export interface Edge {
  pool: PoolMeta;
  /** lowercase */
  from: string;
  to: string;
  tokenIn: Address;
  tokenOut: Address;
  /** −ln(rate·(1−fee)); +Infinity when the pool has no price (empty side). */
  weight: number;
}

/** ln of a positive bigint (float, ranking only). */
export function lnBig(x: bigint): number {
  if (x <= 0n) return Number.NEGATIVE_INFINITY;
  // Beyond 2^1000 shift down so the double stays finite.
  const bits = x.toString(2).length;
  if (bits <= 1000) return Math.log(Number(x)); // float-ok: ADR-012 stage-1 weight
  const shift = bits - 1000;
  return Math.log(Number(x >> BigInt(shift))) + shift * Math.LN2; // float-ok: ADR-012 stage-1 weight
}

/** Fee multiplier as ln(1 − fee). */
function lnFeeFactor(pool: PoolMeta): number {
  if (pool.type === "UNISWAP_V3" && pool.feePips !== undefined) return Math.log1p(-pool.feePips / 1_000_000); // float-ok: stage-1
  return Math.log1p(-pool.feeBps / 10_000); // float-ok: stage-1
}

export function edgeWeight(state: PoolState, tokenIn: Address): number {
  const r = spotPriceOf(state, tokenIn);
  if (r.num === 0n || r.den === 0n) return Number.POSITIVE_INFINITY;
  return -(lnBig(r.num) - lnBig(r.den) + lnFeeFactor(state.pool));
}

export class TokenGraph {
  /** Outgoing edges per token (lowercase). */
  readonly out = new Map<string, Edge[]>();
  /** Both edges of each pool (lowercase address). */
  readonly byPool = new Map<string, [Edge, Edge]>();

  /** Builds the graph from the pools that passed the P3.6 filters (see selectPools). */
  constructor(states: Iterable<PoolState>) {
    for (const s of states) {
      const p = s.pool;
      const a: Edge = {
        pool: p,
        from: p.token0.toLowerCase(),
        to: p.token1.toLowerCase(),
        tokenIn: p.token0,
        tokenOut: p.token1,
        weight: edgeWeight(s, p.token0),
      };
      const b: Edge = {
        pool: p,
        from: p.token1.toLowerCase(),
        to: p.token0.toLowerCase(),
        tokenIn: p.token1,
        tokenOut: p.token0,
        weight: edgeWeight(s, p.token1),
      };
      this.byPool.set(p.address.toLowerCase(), [a, b]);
      for (const e of [a, b]) {
        const list = this.out.get(e.from);
        if (list) list.push(e);
        else this.out.set(e.from, [e]);
      }
    }
  }

  get poolCount(): number {
    return this.byPool.size;
  }

  hasPool(address: string): boolean {
    return this.byPool.has(address.toLowerCase());
  }

  /** Incremental update: re-weights only the edges of the given pools (P3.1). Returns pools updated. */
  update(states: Iterable<PoolState>): number {
    let n = 0;
    for (const s of states) {
      const edges = this.byPool.get(s.pool.address.toLowerCase());
      if (!edges) continue;
      edges[0].weight = edgeWeight(s, edges[0].tokenIn);
      edges[1].weight = edgeWeight(s, edges[1].tokenIn);
      n++;
    }
    return n;
  }

  /** Smallest edge weight (for DFS pruning bounds). */
  minWeight(): number {
    let m = Number.POSITIVE_INFINITY;
    for (const [a, b] of this.byPool.values()) m = Math.min(m, a.weight, b.weight);
    return m;
  }
}

/**
 * P3.6 graph limits: both tokens allowed, liquidity ≥ min, and only the deepest `maxPoolsPerPair`
 * pools per unordered token pair.
 */
export function selectPools(
  states: readonly PoolState[],
  opts: {
    allowedTokens: ReadonlySet<string>;
    liquidityUsd: (s: PoolState) => bigint;
    minLiquidityUsd: bigint;
    maxPoolsPerPair: number;
  },
): PoolState[] {
  const byPair = new Map<string, Array<{ s: PoolState; usd: bigint }>>();
  for (const s of states) {
    const t0 = s.pool.token0.toLowerCase();
    const t1 = s.pool.token1.toLowerCase();
    if (!opts.allowedTokens.has(t0) || !opts.allowedTokens.has(t1)) continue;
    const usd = opts.liquidityUsd(s);
    if (usd < opts.minLiquidityUsd) continue;
    const key = t0 < t1 ? `${t0}/${t1}` : `${t1}/${t0}`;
    const list = byPair.get(key);
    if (list) list.push({ s, usd });
    else byPair.set(key, [{ s, usd }]);
  }
  const out: PoolState[] = [];
  for (const list of byPair.values()) {
    list.sort((a, b) => (b.usd > a.usd ? 1 : b.usd < a.usd ? -1 : 0));
    for (const x of list.slice(0, opts.maxPoolsPerPair)) out.push(x.s);
  }
  return out;
}
