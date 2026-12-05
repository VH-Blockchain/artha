import { type Address, isAddressEqual } from "viem";
import { getSqrtRatioAtTick, mulDiv, quoteExactInput, simulateSwap, v2 } from "@arb/amm-math";
import { AdapterError, type PoolState, type PriceMap, type QuoteResult, type Ratio } from "./types";

/**
 * Pure quoting shared by the adapters (P2.9 / P2.10 stay thin). Exact bigint, no RPC.
 */
const BPS = 10_000n;
const Q192 = 1n << 192n;

function direction(state: PoolState, tokenIn: Address): boolean {
  const { token0, token1 } = state.pool;
  if (isAddressEqual(tokenIn, token0)) return true; // zeroForOne
  if (isAddressEqual(tokenIn, token1)) return false;
  throw new AdapterError(`token ${tokenIn} is not in pool ${state.pool.address}`);
}

/** Impact = (ideal − actual) / ideal, where ideal = input after fee at the mid price. Rounded up. */
function impactBps(idealOut: bigint, actualOut: bigint): number {
  if (idealOut <= 0n || actualOut >= idealOut) return 0;
  const bps = ((idealOut - actualOut) * BPS + idealOut - 1n) / idealOut;
  return Number(bps); // float-ok: bps ≤ 10000, an integer ratio for display/risk scoring
}

export function quoteState(state: PoolState, tokenIn: Address, amountIn: bigint): QuoteResult {
  if (amountIn <= 0n) throw new AdapterError("amountIn must be > 0");
  const zeroForOne = direction(state, tokenIn);
  if (state.kind === "V2") {
    const [rIn, rOut] = zeroForOne ? [state.reserve0, state.reserve1] : [state.reserve1, state.reserve0];
    const fee = BigInt(state.pool.feeBps);
    const amountOut = v2.getAmountOut(amountIn, rIn, rOut, fee);
    const ideal = (amountIn * (BPS - fee) * rOut) / (rIn * BPS);
    return { amountIn, amountOut, priceImpactBps: impactBps(ideal, amountOut), ticksCrossed: 0 };
  }
  const s = state.v3;
  const amountOut = quoteExactInput(s, zeroForOne, amountIn);
  const ticksCrossed = simulateSwap(s, zeroForOne, amountIn).initializedTicksCrossed;
  const afterFee = mulDiv(amountIn, 1_000_000n - BigInt(s.feePips), 1_000_000n);
  const p2 = s.sqrtPriceX96 * s.sqrtPriceX96; // token1 per token0 × 2^192
  const ideal = zeroForOne ? mulDiv(afterFee, p2, Q192) : mulDiv(afterFee, Q192, p2);
  return { amountIn, amountOut, priceImpactBps: impactBps(ideal, amountOut), ticksCrossed };
}

/** Mid price of `base` in the other token, raw units (display only, golden rule 2). */
export function spotPriceOf(state: PoolState, base: Address): Ratio {
  const baseIs0 = direction(state, base);
  if (state.kind === "V2") {
    return baseIs0 ? { num: state.reserve1, den: state.reserve0 } : { num: state.reserve0, den: state.reserve1 };
  }
  const p2 = state.v3.sqrtPriceX96 * state.v3.sqrtPriceX96;
  return baseIs0 ? { num: p2, den: Q192 } : { num: Q192, den: p2 };
}

/** USD (1e18) value of `amount` raw units of a token; 0 if no price. */
export function usdValue(amount: bigint, decimals: number, token: Address, prices: PriceMap): bigint {
  const p = prices.get(token.toLowerCase());
  if (p === undefined) return 0n;
  return (amount * p) / 10n ** BigInt(decimals);
}

/**
 * V2: both reserves. V3: the token amounts of in-range liquidity only (what a trade can actually
 * use near the current price), from L and √P: x = L·2^96/√P, y = L·√P/2^96.
 */
export function liquidityUsdOf(state: PoolState, prices: PriceMap): bigint {
  const { token0, token1, decimals0, decimals1 } = state.pool;
  let a0: bigint;
  let a1: bigint;
  if (state.kind === "V2") {
    a0 = state.reserve0;
    a1 = state.reserve1;
  } else {
    const { liquidity, sqrtPriceX96 } = state.v3;
    a0 = mulDiv(liquidity, 1n << 96n, sqrtPriceX96);
    a1 = mulDiv(liquidity, sqrtPriceX96, 1n << 96n);
  }
  return usdValue(a0, decimals0, token0, prices) + usdValue(a1, decimals1, token1, prices);
}

/** Convenience for tests and display: √P at a tick. */
export const sqrtPriceAtTick = getSqrtRatioAtTick;
