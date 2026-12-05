import { require } from "./errors";

/**
 * Constant-product math, exactly as UniswapV2Library (and SushiSwap, which is the same code):
 *   amountOut = amountIn·(10000−fee)·rOut / (rIn·10000 + amountIn·(10000−fee))
 * With feeBps = 30 this is identical, floor for floor, to Uniswap's 997/1000 form (both sides ×10).
 * Verified against the deployed UniswapV2Router02 in v2.test.ts.
 */
const BPS = 10_000n;

function checkFee(feeBps: bigint): void {
  require(feeBps >= 0n && feeBps < BPS, "FEE_BPS_OUT_OF_RANGE");
}

/** UniswapV2Library.getAmountOut. Rounds DOWN (in the pool's favor). */
export function getAmountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint, feeBps = 30n): bigint {
  checkFee(feeBps);
  require(amountIn > 0n, "INSUFFICIENT_INPUT_AMOUNT");
  require(reserveIn > 0n && reserveOut > 0n, "INSUFFICIENT_LIQUIDITY");
  const amountInWithFee = amountIn * (BPS - feeBps);
  return (amountInWithFee * reserveOut) / (reserveIn * BPS + amountInWithFee);
}

/** UniswapV2Library.getAmountIn: smallest input that yields at least `amountOut`. Rounds UP. */
export function getAmountIn(amountOut: bigint, reserveIn: bigint, reserveOut: bigint, feeBps = 30n): bigint {
  checkFee(feeBps);
  require(amountOut > 0n, "INSUFFICIENT_OUTPUT_AMOUNT");
  require(reserveIn > 0n && reserveOut > 0n, "INSUFFICIENT_LIQUIDITY");
  require(amountOut < reserveOut, "INSUFFICIENT_LIQUIDITY");
  return (reserveIn * amountOut * BPS) / ((reserveOut - amountOut) * (BPS - feeBps)) + 1n;
}

/** Chained getAmountOut across hops, like UniswapV2Library.getAmountsOut. */
export function getAmountsOut(
  amountIn: bigint,
  hops: Array<{ reserveIn: bigint; reserveOut: bigint; feeBps?: bigint }>,
): bigint[] {
  const amounts = [amountIn];
  for (const h of hops) amounts.push(getAmountOut(amounts.at(-1)!, h.reserveIn, h.reserveOut, h.feeBps ?? 30n));
  return amounts;
}
