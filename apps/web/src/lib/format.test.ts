import { describe, expect, it } from "vitest";
import { explorerTx, formatAmount, formatBps, formatUsd, shortAddress, timeAgo, trimDecimal } from "./format";

describe("amount formatting (golden rule 1: no floats on raw amounts)", () => {
  it("formats raw base units exactly, beyond 2^53", () => {
    expect(formatAmount("1234567890123456789012", 18)).toBe("1,234.56789"); // truncated to 6, trailing zero trimmed
    expect(formatAmount("123456789012345678901234567890", 18, 18)).toBe("123,456,789,012.34567890123456789");
    expect(formatAmount(1n, 18, 18)).toBe("0.000000000000000001");
  });
  it("truncates, never rounds a profit up", () => {
    expect(formatAmount("1999999", 6, 2)).toBe("1.99");
    expect(trimDecimal("0.0000009", 6)).toBe("0");
  });
  it("keeps the sign of losses", () => {
    expect(formatAmount("-2500000000000000", 18)).toBe("-0.0025");
    expect(formatAmount("-1234000000", 6, 2)).toBe("-1,234");
  });
  it("USD strings", () => {
    expect(formatUsd("1234.5678")).toBe("$1,234.56");
    expect(formatUsd("-0.5")).toBe("-$0.50");
    expect(formatUsd("7")).toBe("$7.00");
    expect(formatUsd(null)).toBe("—");
    expect(formatUsd("2500000", 0)).toBe("$2,500,000");
  });
  it("bps", () => {
    expect(formatBps(90)).toBe("0.90%");
    expect(formatBps(12345)).toBe("123.45%");
    expect(formatBps(-5)).toBe("-0.05%");
  });
  it("addresses, ages, explorer links", () => {
    expect(shortAddress("0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2")).toBe("0xC02a…6Cc2");
    expect(timeAgo(new Date(1_000_000 - 5_000).toISOString(), 1_000_000)).toBe("5s ago");
    expect(timeAgo(new Date(0).toISOString(), 7_200_000)).toBe("2h ago");
    expect(explorerTx("https://etherscan.io/", "0xab")).toBe("https://etherscan.io/tx/0xab");
    expect(explorerTx(null, "0xab")).toBeNull();
  });
});
