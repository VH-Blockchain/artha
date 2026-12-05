import { getSqrtRatioAtTick, InsufficientTickData, v2 } from "@arb/amm-math";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "./registry";
import { liquidityUsdOf, quoteState, spotPriceOf } from "./quote";
import { AdapterError, type IDexAdapter, type PoolMeta, type PoolState } from "./types";

const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const E18 = 10n ** 18n;

const meta = (over: Partial<PoolMeta> = {}): PoolMeta => ({
  chainId: 1,
  dexKey: "uniswap-v2",
  type: "UNISWAP_V2",
  address: "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc",
  token0: USDC, // USDC < WETH by address
  token1: WETH,
  decimals0: 6,
  decimals1: 18,
  feeBps: 30,
  ...over,
});

// 30M USDC / 10k WETH ⇒ 3000 USDC per WETH
const v2State: PoolState = {
  kind: "V2",
  pool: meta(),
  blockNumber: 1n,
  reserve0: 30_000_000n * 10n ** 6n,
  reserve1: 10_000n * E18,
};

/** Minimal adapter: proves IDexAdapter is implementable with the shared helpers. */
function fakeAdapter(chainId: number, key: string): IDexAdapter {
  return {
    key,
    type: "UNISWAP_V2",
    chainId,
    discoverPools: async () => [],
    fetchState: async () => [],
    quote: quoteState,
    spotPrice: spotPriceOf,
    feeBps: (p) => p.feeBps,
    liquidityUsd: liquidityUsdOf,
    encodeSwap: () => ({ adapterId: 1, data: "0x" }),
    estimateHopGas: () => 100_000n,
  };
}

describe("AdapterRegistry", () => {
  it("resolves by (chainId, dexKey), lists per chain, refuses duplicates", () => {
    const reg = new AdapterRegistry()
      .register(fakeAdapter(1, "uniswap-v2"))
      .register(fakeAdapter(1, "sushiswap-v2"))
      .register(fakeAdapter(8453, "uniswap-v2"));
    expect(reg.get(8453, "uniswap-v2").chainId).toBe(8453);
    expect(reg.forPool(meta()).key).toBe("uniswap-v2");
    expect(reg.list(1).map((a) => a.key)).toEqual(["sushiswap-v2", "uniswap-v2"]);
    expect(() => reg.register(fakeAdapter(1, "uniswap-v2"))).toThrow(/already registered/);
    expect(() => reg.get(42161, "uniswap-v2")).toThrow(AdapterError);
  });
});

describe("quoteState (V2)", () => {
  it("equals amm-math exactly and reports price impact", () => {
    const q = quoteState(v2State, WETH, E18);
    expect(q.amountOut).toBe(v2.getAmountOut(E18, 10_000n * E18, 30_000_000n * 10n ** 6n));
    expect(q.priceImpactBps).toBe(1); // 1 WETH into 10k WETH ≈ 0.01% impact
    expect(quoteState(v2State, WETH, 1_000n * E18).priceImpactBps).toBeGreaterThan(800);
  });
  it("rejects tokens outside the pool and non-positive amounts", () => {
    expect(() => quoteState(v2State, "0x0000000000000000000000000000000000000001", 1n)).toThrow(/not in pool/);
    expect(() => quoteState(v2State, WETH, 0n)).toThrow(AdapterError);
  });
  it("spot price and USD liquidity are exact ratios", () => {
    expect(spotPriceOf(v2State, WETH)).toEqual({ num: 30_000_000n * 10n ** 6n, den: 10_000n * E18 });
    const prices = new Map([
      [WETH.toLowerCase(), 3_000n * E18],
      [USDC.toLowerCase(), E18],
    ]);
    expect(liquidityUsdOf(v2State, prices)).toBe(60_000_000n * E18);
    expect(liquidityUsdOf(v2State, new Map())).toBe(0n);
  });
});

describe("quoteState (V3, one in-range position)", () => {
  const tick = 0;
  const state: PoolState = {
    kind: "V3",
    pool: meta({ dexKey: "uniswap-v3", type: "UNISWAP_V3", feeBps: 5, feePips: 500, tickSpacing: 10, decimals0: 18 }),
    blockNumber: 1n,
    v3: {
      sqrtPriceX96: getSqrtRatioAtTick(tick),
      tick,
      liquidity: 10n ** 24n,
      feePips: 500,
      tickSpacing: 10,
      // Position [-1000, 1000): bitmap words −1 and 0 hold its two ticks.
      tickBitmap: new Map([
        [-1, 1n << 156n], // compressed −100 → word −1, bit 156
        [0, 1n << 100n], // compressed 100 → word 0, bit 100
      ]),
      wordRange: { min: -2, max: 1 },
      liquidityNet: new Map([
        [-1000, 10n ** 24n],
        [1000, -(10n ** 24n)],
      ]),
    },
  };

  it("quotes a small swap near 1:1 minus the 0.05% fee", () => {
    const q = quoteState(state, USDC, E18);
    expect(q.amountOut).toBeLessThan(E18);
    expect(q.amountOut).toBeGreaterThan((E18 * 9_994n) / 10_000n);
    expect(q.ticksCrossed).toBe(0);
  });
  it("refuses to quote beyond the fetched tick window instead of guessing", () => {
    expect(() => quoteState(state, USDC, 10n ** 26n)).toThrow(InsufficientTickData);
  });
});
