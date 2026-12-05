import { describe, expect, it } from "vitest";
import {
  applyBps,
  fromUnits,
  minOutWithSlippage,
  mulDiv,
  parseBigInt,
  Rounding,
  stringifyJson,
  toUnits,
  UINT256_MAX,
} from "./bigint";

describe("mulDiv", () => {
  it("rounds down by default and up on request", () => {
    expect(mulDiv(10n, 1n, 3n)).toBe(3n);
    expect(mulDiv(10n, 1n, 3n, Rounding.UP)).toBe(4n);
    expect(mulDiv(9n, 1n, 3n, Rounding.UP)).toBe(3n); // exact: no bump
  });
  it("handles uint256-sized intermediates exactly", () => {
    expect(mulDiv(UINT256_MAX, UINT256_MAX, UINT256_MAX)).toBe(UINT256_MAX);
    expect(mulDiv(UINT256_MAX, 2n, 2n)).toBe(UINT256_MAX);
  });
  it("rejects division by zero and negatives", () => {
    expect(() => mulDiv(1n, 1n, 0n)).toThrow(RangeError);
    expect(() => mulDiv(-1n, 1n, 1n)).toThrow(RangeError);
  });
});

describe("bps helpers", () => {
  it("computes a 0.3% fee (Uniswap V2) on 1e18 wei", () => {
    expect(applyBps(10n ** 18n, 30n)).toBe(3n * 10n ** 15n);
  });
  it("rounds fees owed up", () => {
    expect(applyBps(1n, 30n, Rounding.UP)).toBe(1n);
    expect(applyBps(1n, 30n)).toBe(0n);
  });
  it("derives minOut conservatively", () => {
    expect(minOutWithSlippage(1_000_000n, 50n)).toBe(995_000n); // 0.5%
    expect(minOutWithSlippage(999n, 1n)).toBe(998n); // 998.9001 → floor
  });
  it("rejects bps outside 0..10000", () => {
    expect(() => applyBps(1n, 10_001n)).toThrow(RangeError);
  });
});

describe("serialization", () => {
  it("parses only decimal integer strings", () => {
    expect(parseBigInt("115792089237316195423570985008687907853269984665640564039457584007913129639935")).toBe(
      UINT256_MAX,
    );
    for (const bad of ["1.5", "0x10", "1e18", "", " 1"]) expect(() => parseBigInt(bad)).toThrow(TypeError);
  });
  it("serializes bigint as strings", () => {
    expect(stringifyJson({ amount: 10n ** 30n, n: 1 })).toBe('{"amount":"1000000000000000000000000000000","n":1}');
  });
});

describe("toUnits / fromUnits", () => {
  it("converts exactly in both directions", () => {
    expect(toUnits("1.5", 6)).toBe(1_500_000n);
    expect(toUnits("0.000001", 6)).toBe(1n);
    expect(toUnits("42", 0)).toBe(42n);
    expect(toUnits("-2.25", 18)).toBe(-2_250_000_000_000_000_000n);
    expect(fromUnits(1_500_000n, 6)).toBe("1.5");
    expect(fromUnits(1n, 18)).toBe("0.000000000000000001");
    expect(fromUnits(0n, 6)).toBe("0");
    expect(fromUnits(-2_250_000n, 6)).toBe("-2.25");
  });
  it("round-trips values a float would corrupt", () => {
    const v = "123456789012345678.123456789012345678";
    expect(fromUnits(toUnits(v, 18), 18)).toBe(v);
    expect(toUnits("0.1", 18) + toUnits("0.2", 18)).toBe(toUnits("0.3", 18)); // float-ok: documents 0.1+0.2
  });
  it("accepts surplus trailing zeros but refuses to round", () => {
    expect(toUnits("1.500000000", 6)).toBe(1_500_000n);
    expect(() => toUnits("1.0000001", 6)).toThrow(/more than 6 decimal places/);
  });
  it("rejects non-decimal input and bad decimals", () => {
    for (const bad of ["", "1e18", "0x10", "1,5", ".5", "1.", "abc"]) expect(() => toUnits(bad, 18)).toThrow(TypeError);
    expect(() => toUnits("1", -1)).toThrow(RangeError);
    expect(() => fromUnits(1n, 1.5)).toThrow(RangeError);
  });
});
