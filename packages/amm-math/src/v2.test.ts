import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import fixture from "../test/fixtures/v2-router-vectors.json" with { type: "json" };
import { AmmMathError } from "./errors";
import { getAmountIn, getAmountOut, getAmountsOut } from "./v2";

const UINT112 = (1n << 112n) - 1n;

describe("V2 vs the deployed UniswapV2Router02", () => {
  it(`matches all ${fixture.vectors.length} router vectors exactly (${fixture.source})`, () => {
    for (const v of fixture.vectors) {
      const [a, rIn, rOut] = [BigInt(v.amount), BigInt(v.reserveIn), BigInt(v.reserveOut)];
      expect(getAmountOut(a, rIn, rOut), `getAmountOut(${v.amount}, ${v.reserveIn}, ${v.reserveOut})`).toBe(
        BigInt(v.amountOut),
      );
      if (v.amountIn !== null)
        expect(getAmountIn(a, rIn, rOut), `getAmountIn(${v.amount}, …)`).toBe(BigInt(v.amountIn));
    }
  });
});

describe("V2 properties", () => {
  const reserves = fc.bigInt({ min: 1000n, max: UINT112 });
  const amount = fc.bigInt({ min: 1n, max: 1n << 100n });
  const fee = fc.bigInt({ min: 0n, max: 100n });

  it("never pays out the whole reserve", () => {
    fc.assert(fc.property(amount, reserves, reserves, fee, (a, rIn, rOut, f) => getAmountOut(a, rIn, rOut, f) < rOut));
  });
  it("is monotonic in amountIn and decreasing in fee", () => {
    fc.assert(
      fc.property(amount, amount, reserves, reserves, fee, (a, b, rIn, rOut, f) => {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        return (
          getAmountOut(lo, rIn, rOut, f) <= getAmountOut(hi, rIn, rOut, f) &&
          getAmountOut(hi, rIn, rOut, f + 1n) <= getAmountOut(hi, rIn, rOut, f)
        );
      }),
    );
  });
  it("getAmountIn is the minimal input reaching amountOut", () => {
    fc.assert(
      fc.property(reserves, reserves, fc.bigInt({ min: 1n, max: 1n << 60n }), fee, (rIn, rOut, want, f) => {
        fc.pre(want < rOut);
        const need = getAmountIn(want, rIn, rOut, f);
        return (
          getAmountOut(need, rIn, rOut, f) >= want && (need === 1n || getAmountOut(need - 1n, rIn, rOut, f) <= want)
        );
      }),
    );
  });
  it("30 bps equals Uniswap's 997/1000 formula", () => {
    fc.assert(
      fc.property(amount, reserves, reserves, (a, rIn, rOut) => {
        const uni = (a * 997n * rOut) / (rIn * 1000n + a * 997n);
        return getAmountOut(a, rIn, rOut) === uni;
      }),
    );
  });
  it("chains hops and reverts like the library", () => {
    expect(getAmountsOut(10n ** 18n, [{ reserveIn: 10n ** 21n, reserveOut: 3n * 10n ** 9n }])).toHaveLength(2);
    expect(() => getAmountOut(0n, 1n, 1n)).toThrow(/INSUFFICIENT_INPUT_AMOUNT/);
    expect(() => getAmountOut(1n, 0n, 1n)).toThrow(AmmMathError);
    expect(() => getAmountIn(5n, 10n, 5n)).toThrow(/INSUFFICIENT_LIQUIDITY/);
  });
});
