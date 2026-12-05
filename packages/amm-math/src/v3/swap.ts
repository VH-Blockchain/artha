import { AmmMathError, require } from "../errors";
import { leastSignificantBit, mostSignificantBit } from "./bit-math";
import { MAX_UINT128 } from "./constants";
import { computeSwapStep } from "./swap-math";
import {
  getSqrtRatioAtTick,
  getTickAtSqrtRatio,
  MAX_SQRT_RATIO,
  MAX_TICK,
  MIN_SQRT_RATIO,
  MIN_TICK,
} from "./tick-math";

/**
 * Off-chain replica of UniswapV3Pool.swap's price/amount loop, over tick data fetched at one block.
 * Exact (same rounding) as long as every bitmap word the swap walks through was fetched; otherwise
 * it throws InsufficientTickData rather than returning a quote that might be wrong.
 */
export interface V3PoolState {
  sqrtPriceX96: bigint;
  tick: number;
  /** In-range liquidity (uint128). */
  liquidity: bigint;
  /** Hundredths of a bip (500 = 0.05%). */
  feePips: number;
  tickSpacing: number;
  /** tickBitmap(wordPos) for every word in [wordRange.min, wordRange.max]. Absent inside the range = 0. */
  tickBitmap: ReadonlyMap<number, bigint>;
  wordRange: { min: number; max: number };
  /** liquidityNet (int128) of every initialized tick inside the fetched words. */
  liquidityNet: ReadonlyMap<number, bigint>;
}

export class InsufficientTickData extends AmmMathError {
  constructor(readonly wordPos: number) {
    super(`TICK_DATA_EXHAUSTED: bitmap word ${wordPos} was not fetched; widen the window or use quoteOnChain`);
    this.name = "InsufficientTickData";
  }
}

/** TickBitmap.position: compressed tick → (word, bit). Arithmetic shift, like Solidity int24 >> 8. */
function position(compressed: number): { wordPos: number; bitPos: number } {
  return { wordPos: compressed >> 8, bitPos: compressed & 0xff };
}

function wordAt(state: V3PoolState, wordPos: number): bigint {
  if (wordPos < state.wordRange.min || wordPos > state.wordRange.max) throw new InsufficientTickData(wordPos);
  return state.tickBitmap.get(wordPos) ?? 0n;
}

/** TickBitmap.nextInitializedTickWithinOneWord. `lte` = search to the left (zeroForOne). */
export function nextInitializedTickWithinOneWord(
  state: V3PoolState,
  tick: number,
  lte: boolean,
): { next: number; initialized: boolean } {
  const spacing = state.tickSpacing;
  // Solidity int division truncates toward zero; round toward negative infinity for negatives.
  let compressed = (tick - (tick % spacing)) / spacing;
  if (tick < 0 && tick % spacing !== 0) compressed--;

  if (lte) {
    const { wordPos, bitPos } = position(compressed);
    const mask = (1n << BigInt(bitPos)) - 1n + (1n << BigInt(bitPos)); // all bits at or right of bitPos
    const masked = wordAt(state, wordPos) & mask;
    const initialized = masked !== 0n;
    const next = initialized
      ? (compressed - (bitPos - mostSignificantBit(masked))) * spacing
      : (compressed - bitPos) * spacing;
    return { next, initialized };
  }
  const { wordPos, bitPos } = position(compressed + 1);
  const mask = ~((1n << BigInt(bitPos)) - 1n) & ((1n << 256n) - 1n); // all bits at or left of bitPos
  const masked = wordAt(state, wordPos) & mask;
  const initialized = masked !== 0n;
  const next = initialized
    ? (compressed + 1 + (leastSignificantBit(masked) - bitPos)) * spacing
    : (compressed + 1 + (255 - bitPos)) * spacing;
  return { next, initialized };
}

/** LiquidityMath.addDelta (uint128 + int128). */
function addDelta(x: bigint, y: bigint): bigint {
  const z = x + y;
  require(z >= 0n, "LS");
  require(z <= MAX_UINT128, "LA");
  return z;
}

export interface V3SwapResult {
  /** Pool-perspective deltas: positive = paid into the pool, negative = paid out. */
  amount0: bigint;
  amount1: bigint;
  sqrtPriceX96After: bigint;
  tickAfter: number;
  liquidityAfter: bigint;
  /** Initialized ticks crossed (each costs extra gas on-chain). */
  initializedTicksCrossed: number;
}

/**
 * UniswapV3Pool.swap without transfers. `amountSpecified` > 0 = exact input, < 0 = exact output.
 * Price limit defaults to the extreme QuoterV2 uses (MIN/MAX_SQRT_RATIO ± 1).
 */
export function simulateSwap(
  state: V3PoolState,
  zeroForOne: boolean,
  amountSpecified: bigint,
  sqrtPriceLimitX96?: bigint,
): V3SwapResult {
  require(amountSpecified !== 0n, "AS");
  const limit = sqrtPriceLimitX96 ?? (zeroForOne ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n);
  require(zeroForOne
    ? limit < state.sqrtPriceX96 && limit > MIN_SQRT_RATIO
    : limit > state.sqrtPriceX96 && limit < MAX_SQRT_RATIO, "SPL");
  const exactInput = amountSpecified > 0n;
  let remaining = amountSpecified;
  let calculated = 0n;
  let sqrtPrice = state.sqrtPriceX96;
  let tick = state.tick;
  let liquidity = state.liquidity;
  let initializedTicksCrossed = 0;

  while (remaining !== 0n && sqrtPrice !== limit) {
    const sqrtPriceStart = sqrtPrice;
    let { next: tickNext, initialized } = nextInitializedTickWithinOneWord(state, tick, zeroForOne);
    if (tickNext < MIN_TICK) tickNext = MIN_TICK;
    else if (tickNext > MAX_TICK) tickNext = MAX_TICK;
    const sqrtPriceNext = getSqrtRatioAtTick(tickNext);
    const target = (zeroForOne ? sqrtPriceNext < limit : sqrtPriceNext > limit) ? limit : sqrtPriceNext;

    const step = computeSwapStep(sqrtPrice, target, liquidity, remaining, state.feePips);
    sqrtPrice = step.sqrtRatioNextX96;
    if (exactInput) {
      remaining -= step.amountIn + step.feeAmount;
      calculated -= step.amountOut;
    } else {
      remaining += step.amountOut;
      calculated += step.amountIn + step.feeAmount;
    }
    // (The protocol fee only splits feeAmount between LPs and protocol: trader amounts are unchanged.)

    if (sqrtPrice === sqrtPriceNext) {
      if (initialized) {
        const net = state.liquidityNet.get(tickNext);
        if (net === undefined)
          throw new AmmMathError(`TICK_DATA_MISSING: liquidityNet for initialized tick ${tickNext}`);
        liquidity = addDelta(liquidity, zeroForOne ? -net : net);
        initializedTicksCrossed++;
      }
      tick = zeroForOne ? tickNext - 1 : tickNext;
    } else if (sqrtPrice !== sqrtPriceStart) {
      tick = getTickAtSqrtRatio(sqrtPrice);
    }
  }

  const [amount0, amount1] =
    zeroForOne === exactInput ? [amountSpecified - remaining, calculated] : [calculated, amountSpecified - remaining];
  return {
    amount0,
    amount1,
    sqrtPriceX96After: sqrtPrice,
    tickAfter: tick,
    liquidityAfter: liquidity,
    initializedTicksCrossed,
  };
}

/**
 * Exact-input quote like QuoterV2.quoteExactInputSingle (no price limit). Throws if the pool
 * cannot fill the whole input (QuoterV2 would return a partial fill; we refuse partial fills).
 */
export function quoteExactInput(state: V3PoolState, zeroForOne: boolean, amountIn: bigint): bigint {
  require(amountIn > 0n, "AMOUNT_IN_ZERO");
  const r = simulateSwap(state, zeroForOne, amountIn);
  const consumed = zeroForOne ? r.amount0 : r.amount1;
  require(consumed === amountIn, "INSUFFICIENT_LIQUIDITY_FOR_FULL_FILL");
  return -(zeroForOne ? r.amount1 : r.amount0);
}
