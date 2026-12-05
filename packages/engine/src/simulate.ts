import type { Address } from "viem";
import { simulateSwap } from "@arb/amm-math";
import type { IDexAdapter, PoolMeta, PoolState } from "@arb/dex-adapters";
import type { Cycle } from "./cycles";

/**
 * Exact route simulation (P3.7): every hop through the adapter's bigint quote() on the state of the
 * pinned block. No floats, and no rounding beyond what the pools themselves do.
 */
export interface AdapterLookup {
  forPool(pool: PoolMeta): IDexAdapter;
}

export interface HopResult {
  pool: PoolMeta;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  amountOut: bigint;
  priceImpactBps: number;
  /** LP fee paid on this hop, in tokenIn units (rounded up). Already inside amountOut; reported for audit. */
  feeAmount: bigint;
  ticksCrossed: number;
  gas: bigint;
  /** V3: bitmap words between the post-swap tick and the edge of the fetched window. null for V2. */
  v3WindowMarginWords: number | null;
  stateBlock: bigint;
}

export interface SimulatedRoute {
  amountIn: bigint;
  amountOut: bigint;
  hops: HopResult[];
}

export class RouteSimulationError extends Error {
  constructor(
    message: string,
    readonly hopIndex: number,
  ) {
    super(message);
    this.name = "RouteSimulationError";
  }
}

export type StateLookup = ReadonlyMap<string, PoolState>;

function feeOf(pool: PoolMeta, amountIn: bigint): bigint {
  const [num, den] =
    pool.type === "UNISWAP_V3" && pool.feePips !== undefined
      ? [BigInt(pool.feePips), 1_000_000n]
      : [BigInt(pool.feeBps), 10_000n];
  return (amountIn * num + den - 1n) / den;
}

function windowMargin(state: PoolState, zeroForOne: boolean, amountIn: bigint): number | null {
  if (state.kind !== "V3") return null;
  const { tickAfter } = simulateSwap(state.v3, zeroForOne, amountIn);
  const word = Math.floor(tickAfter / state.v3.tickSpacing) >> 8; // float-ok: int24 tick arithmetic
  return Math.min(word - state.v3.wordRange.min, state.v3.wordRange.max - word);
}

/**
 * Simulates `cycle` with `amountIn` of its start token. Throws RouteSimulationError when a hop cannot
 * be quoted exactly (missing state, empty pool, V3 tick window exhausted). `detail` adds the V3
 * window margins, which cost one more swap simulation per V3 hop.
 */
export function simulateRoute(
  cycle: Cycle,
  amountIn: bigint,
  states: StateLookup,
  adapters: AdapterLookup,
  detail = false,
): SimulatedRoute {
  const hops: HopResult[] = [];
  let amount = amountIn;
  for (const [i, e] of cycle.edges.entries()) {
    const state = states.get(e.pool.address.toLowerCase());
    if (!state) throw new RouteSimulationError(`no state for pool ${e.pool.address}`, i);
    const adapter = adapters.forPool(e.pool);
    let q;
    try {
      q = adapter.quote(state, e.tokenIn, amount);
    } catch (err) {
      throw new RouteSimulationError(
        `hop ${i} (${e.pool.dexKey} ${e.pool.address}): ${err instanceof Error ? err.message : String(err)}`,
        i,
      );
    }
    if (q.amountOut <= 0n) throw new RouteSimulationError(`hop ${i} returns 0`, i);
    const zeroForOne = e.tokenIn.toLowerCase() === e.pool.token0.toLowerCase();
    hops.push({
      pool: e.pool,
      tokenIn: e.tokenIn,
      tokenOut: e.tokenOut,
      amountIn: amount,
      amountOut: q.amountOut,
      priceImpactBps: q.priceImpactBps,
      feeAmount: feeOf(e.pool, amount),
      ticksCrossed: q.ticksCrossed,
      gas: adapter.estimateHopGas(e.pool, q.ticksCrossed),
      v3WindowMarginWords: detail ? windowMargin(state, zeroForOne, amount) : null,
      stateBlock: state.blockNumber,
    });
    amount = q.amountOut;
  }
  return { amountIn, amountOut: amount, hops };
}
