import { Token } from "@uniswap/sdk-core";
import { FullMath, Pool, SqrtPriceMath, SwapMath, TICK_SPACINGS, FeeAmount, TickMath } from "@uniswap/v3-sdk";
import * as fc from "fast-check";
import JSBI from "jsbi";
import { describe, expect, it } from "vitest";
import {
  computeSwapStep,
  getAmount0Delta,
  getAmount1Delta,
  getNextSqrtPriceFromInput,
  getNextSqrtPriceFromOutput,
  getSqrtRatioAtTick,
  AmmMathError,
  getTickAtSqrtRatio,
  InsufficientTickData,
  MAX_UINT160,
  MAX_UINT256,
  MAX_SQRT_RATIO,
  MAX_TICK,
  MIN_SQRT_RATIO,
  MIN_TICK,
  mulDiv,
  quoteExactInput,
  simulateSwap,
  type V3PoolState,
} from "./index";

/**
 * Differential tests against @uniswap/v3-sdk, Uniswap's own port of v3-core (BUILD_PLAN P2.8).
 * Rule: for every input, both throw or both return the same value.
 */
const J = (x: bigint) => JSBI.BigInt(x.toString());
const B = (x: JSBI) => BigInt(x.toString());
/**
 * The SDK uses unbounded JSBI and skips some Solidity overflow reverts (FullMath result > uint256,
 * SafeCast toUint160). Where we revert with *_OVERFLOW and the SDK returns a value that is out of
 * that range, v3-core would revert too, so that counts as a match.
 */
const same = (ours: () => bigint | number, sdk: () => bigint | number, bound = MAX_UINT256): boolean => {
  let a: bigint | number | "throw";
  let b: bigint | number | "throw";
  let overflow = false;
  try {
    a = ours();
  } catch (e) {
    a = "throw";
    overflow = e instanceof AmmMathError && e.reason.endsWith("OVERFLOW");
  }
  try {
    b = sdk();
  } catch {
    b = "throw";
  }
  if (overflow && typeof b === "bigint" && b > bound) return true;
  return a === b;
};

const sqrtPrice = fc.bigInt({ min: MIN_SQRT_RATIO, max: MAX_SQRT_RATIO - 1n });
const liquidity = fc.oneof(fc.bigInt({ min: 1n, max: 1n << 40n }), fc.bigInt({ min: 1n, max: (1n << 128n) - 1n }));
const amount = fc.oneof(fc.bigInt({ min: 0n, max: 1n << 64n }), fc.bigInt({ min: 0n, max: (1n << 200n) - 1n }));
const RUNS = { numRuns: 2_000 };

describe("TickMath", () => {
  it("matches the v3-core boundary constants", () => {
    expect(getSqrtRatioAtTick(MIN_TICK)).toBe(MIN_SQRT_RATIO);
    expect(getSqrtRatioAtTick(MAX_TICK)).toBe(MAX_SQRT_RATIO);
    expect(getSqrtRatioAtTick(0)).toBe(1n << 96n);
    expect(getTickAtSqrtRatio(MIN_SQRT_RATIO)).toBe(MIN_TICK);
    expect(getTickAtSqrtRatio(MAX_SQRT_RATIO - 1n)).toBe(MAX_TICK - 1);
    expect(() => getSqrtRatioAtTick(MAX_TICK + 1)).toThrow();
    expect(() => getTickAtSqrtRatio(MAX_SQRT_RATIO)).toThrow();
  });
  it("getSqrtRatioAtTick == SDK for random ticks", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: MIN_TICK, max: MAX_TICK }),
        (t) => getSqrtRatioAtTick(t) === B(TickMath.getSqrtRatioAtTick(t)),
      ),
      RUNS,
    );
  });
  it("getTickAtSqrtRatio == SDK and is the floor tick", () => {
    fc.assert(
      fc.property(sqrtPrice, (p) => {
        const t = getTickAtSqrtRatio(p);
        return (
          t === TickMath.getTickAtSqrtRatio(J(p)) &&
          getSqrtRatioAtTick(t) <= p &&
          (t === MAX_TICK || getSqrtRatioAtTick(t + 1) > p)
        );
      }),
      RUNS,
    );
  });
});

describe("Solidity overflow reverts (where the SDK is lenient)", () => {
  it("mulDiv reverts when the result exceeds uint256", () => {
    expect(() => mulDiv(1n << 200n, 1n << 100n, 1n)).toThrow(/MULDIV_OVERFLOW/);
  });
  it("price moves past uint160 revert (SafeCast.toUint160)", () => {
    expect(() => getNextSqrtPriceFromInput(MIN_SQRT_RATIO, 1n, 1n << 64n, false)).toThrow(/UINT160_OVERFLOW/);
  });
});

describe("FullMath / SqrtPriceMath == SDK", () => {
  it("mulDiv", () => {
    fc.assert(
      fc.property(amount, amount, fc.bigInt({ min: 1n, max: 1n << 128n }), (a, b, d) =>
        same(
          () => mulDiv(a, b, d),
          () => B(FullMath.mulDivRoundingUp(J(a), J(b), J(d))) - ((a * b) % d === 0n ? 0n : 1n),
        ),
      ),
      RUNS,
    );
  });
  it("getAmount0Delta / getAmount1Delta", () => {
    fc.assert(
      fc.property(
        sqrtPrice,
        sqrtPrice,
        liquidity,
        fc.boolean(),
        (a, b, l, up) =>
          same(
            () => getAmount0Delta(a, b, l, up),
            () => B(SqrtPriceMath.getAmount0Delta(J(a), J(b), J(l), up)),
          ) &&
          same(
            () => getAmount1Delta(a, b, l, up),
            () => B(SqrtPriceMath.getAmount1Delta(J(a), J(b), J(l), up)),
          ),
      ),
      RUNS,
    );
  });
  it("getNextSqrtPriceFromInput / FromOutput", () => {
    fc.assert(
      fc.property(
        sqrtPrice,
        liquidity,
        amount,
        fc.boolean(),
        (p, l, a, z) =>
          same(
            () => getNextSqrtPriceFromInput(p, l, a, z),
            () => B(SqrtPriceMath.getNextSqrtPriceFromInput(J(p), J(l), J(a), z)),
            MAX_UINT160,
          ) &&
          same(
            () => getNextSqrtPriceFromOutput(p, l, a, z),
            () => B(SqrtPriceMath.getNextSqrtPriceFromOutput(J(p), J(l), J(a), z)),
            MAX_UINT160,
          ),
      ),
      RUNS,
    );
  });
});

describe("SwapMath.computeSwapStep == SDK", () => {
  it("charges no fee at 0 pips and rejects fees ≥ 100%", () => {
    const s = computeSwapStep(1n << 96n, (1n << 96n) / 2n, 10n ** 18n, 10n ** 15n, 0);
    expect(s.feeAmount).toBe(0n);
    expect(s.amountIn).toBe(10n ** 15n);
    expect(() => computeSwapStep(1n << 96n, 1n << 95n, 1n, 1n, 1_000_000)).toThrow(/FEE_PIPS/);
  });

  it("exact input and exact output, all four directions", () => {
    fc.assert(
      fc.property(
        sqrtPrice,
        sqrtPrice,
        liquidity,
        fc.bigInt({ min: -(1n << 120n), max: 1n << 120n }),
        fc.constantFrom(FeeAmount.LOWEST, FeeAmount.LOW, FeeAmount.MEDIUM, FeeAmount.HIGH),
        (cur, target, l, rem, fee) => {
          let ours: string;
          let sdk: string;
          try {
            const s = computeSwapStep(cur, target, l, rem, fee);
            ours = [s.sqrtRatioNextX96, s.amountIn, s.amountOut, s.feeAmount].join();
          } catch {
            ours = "throw";
          }
          try {
            sdk = SwapMath.computeSwapStep(J(cur), J(target), J(l), J(rem), fee)
              .map((x) => x.toString())
              .join();
          } catch {
            sdk = "throw";
          }
          return ours === sdk;
        },
      ),
      RUNS,
    );
  });
});

// ── Whole swap loop vs SDK Pool.getOutputAmount (same tick data) ──

const token0 = new Token(1, "0x0000000000000000000000000000000000000001", 18, "T0");
const token1 = new Token(1, "0x0000000000000000000000000000000000000002", 18, "T1");

/** Random pool: symmetric LP positions so liquidityNet sums to zero, like a real pool. */
const poolArb = fc
  .record({
    fee: fc.constantFrom(FeeAmount.LOWEST, FeeAmount.LOW, FeeAmount.MEDIUM, FeeAmount.HIGH),
    positions: fc.array(
      fc.record({
        a: fc.integer({ min: -2_000, max: 2_000 }),
        b: fc.integer({ min: -2_000, max: 2_000 }),
        l: fc.bigInt({ min: 10n ** 15n, max: 10n ** 24n }),
      }),
      { minLength: 1, maxLength: 8 },
    ),
    tickOffset: fc.integer({ min: -1_500, max: 1_500 }),
  })
  .map(({ fee, positions, tickOffset }) => {
    const spacing = TICK_SPACINGS[fee];
    const net = new Map<number, bigint>();
    let liq = 0n;
    const tick = tickOffset * 1; // current tick (any integer, not only multiples of spacing)
    for (const p of positions) {
      let lo = Math.min(p.a, p.b) * spacing; // float-ok: tick indices
      let hi = Math.max(p.a, p.b) * spacing; // float-ok: tick indices
      if (lo === hi) hi += spacing;
      lo = Math.max(lo, -887_200); // float-ok: tick indices
      hi = Math.min(hi, 887_200); // float-ok: tick indices
      net.set(lo, (net.get(lo) ?? 0n) + p.l);
      net.set(hi, (net.get(hi) ?? 0n) - p.l);
      if (lo <= tick && tick < hi) liq += p.l;
    }
    for (const [t, n] of net) if (n === 0n) net.delete(t);
    return { fee, spacing, net, liq, tick };
  });

function toState(p: {
  fee: number;
  spacing: number;
  net: Map<number, bigint>;
  liq: bigint;
  tick: number;
}): V3PoolState {
  const bitmap = new Map<number, bigint>();
  for (const t of p.net.keys()) {
    const c = t / p.spacing;
    bitmap.set(c >> 8, (bitmap.get(c >> 8) ?? 0n) | (1n << BigInt(c & 0xff)));
  }
  return {
    sqrtPriceX96: getSqrtRatioAtTick(p.tick),
    tick: p.tick,
    liquidity: p.liq,
    feePips: p.fee,
    tickSpacing: p.spacing,
    tickBitmap: bitmap,
    wordRange: { min: -(1 << 23), max: 1 << 23 }, // every word "fetched" (empty ones are 0)
    liquidityNet: p.net,
  };
}

describe("simulateSwap == SDK Pool (multi-tick swaps)", () => {
  it("exact input, both directions, crossing initialized ticks", async () => {
    let compared = 0;
    let crossed = 0;
    await fc.assert(
      fc.asyncProperty(
        poolArb,
        fc.boolean(),
        fc.bigInt({ min: 1n, max: 10n ** 24n }),
        async (p, zeroForOne, amountIn) => {
          fc.pre(p.liq > 0n);
          const ticks = [...p.net.entries()]
            .toSorted(([a], [b]) => a - b)
            .map(([index, liquidityNet]) => ({
              index,
              liquidityNet: J(liquidityNet),
              liquidityGross: J(liquidityNet < 0n ? -liquidityNet : liquidityNet),
            }));
          const pool = new Pool(token0, token1, p.fee, J(getSqrtRatioAtTick(p.tick)), J(p.liq), p.tick, ticks);
          const state = toState(p);
          let sdk: string;
          let ours: string;
          try {
            const [out] = await pool.getOutputAmount(
              (await import("@uniswap/sdk-core")).CurrencyAmount.fromRawAmount(
                zeroForOne ? token0 : token1,
                J(amountIn).toString(),
              ),
            );
            sdk = out.quotient.toString();
          } catch {
            sdk = "throw";
          }
          try {
            ours = quoteExactInput(state, zeroForOne, amountIn).toString();
          } catch {
            ours = "throw";
          }
          // The SDK returns partial fills when liquidity runs out; we refuse them. Compare full fills.
          if (ours === "throw") return true;
          compared++;
          if (simulateSwap(state, zeroForOne, amountIn).initializedTicksCrossed > 0) crossed++;
          return ours === sdk;
        },
      ),
      { numRuns: 250 },
    );
    // Guard against a vacuous pass: most runs must be real full-fill comparisons, many crossing ticks.
    expect(compared).toBeGreaterThan(150);
    expect(crossed).toBeGreaterThan(30);
    console.log(`simulateSwap vs SDK: ${compared} full-fill comparisons, ${crossed} crossed initialized ticks`);
  }, 120_000);

  it("refuses to quote past the fetched tick window", () => {
    const state: V3PoolState = {
      sqrtPriceX96: getSqrtRatioAtTick(0),
      tick: 0,
      liquidity: 10n ** 18n,
      feePips: 3000,
      tickSpacing: 60,
      tickBitmap: new Map(),
      wordRange: { min: 0, max: 0 },
      liquidityNet: new Map(),
    };
    expect(() => simulateSwap(state, true, 10n ** 30n)).toThrow(InsufficientTickData);
  });
});
