import { describe, expect, it } from "vitest";
import type { Redis } from "ioredis";
import type { StrategyView } from "@arb/db";
import { getKillSwitch } from "@arb/execution";
import { compareDecimal, precheck } from "./precheck";

const strategy = (over: Partial<StrategyView> = {}, cfg: Partial<StrategyView["config"]> = {}): StrategyView => ({
  id: "s1",
  name: "bot",
  mode: "AUTOMATED",
  status: "ACTIVE",
  executorAddress: "0x00000000000000000000000000000000000000e1",
  version: 1,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  config: {
    minNetProfitUsd: "5",
    maxTradeSize: 1_000n,
    maxGasPriceWei: 1n,
    maxGasSpendDaily: 1n,
    maxSlippageBps: 50,
    dailySpendLimitUsd: "100",
    allowedTokens: ["0x00000000000000000000000000000000000000aa", "0x00000000000000000000000000000000000000bb"],
    allowedDexes: ["uniswap-v2"],
    allowedNetworks: [1],
    useFlashLoan: true,
    ...cfg,
  },
  ...over,
});
const opp: { chainId: number; dexes: string[]; netProfitUsd: string | null; tokens: string[]; amountIn: bigint } = {
  chainId: 1,
  dexes: ["uniswap-v2"],
  netProfitUsd: "12.5",
  tokens: ["0x00000000000000000000000000000000000000AA", "0x00000000000000000000000000000000000000bb"],
  amountIn: 500n,
};

describe("precheck (static strategy limits before queueing)", () => {
  it("passes when every limit holds", () => {
    expect(precheck(strategy(), opp)).toBeNull();
  });
  it.each([
    ["NOT_AUTOMATED", strategy({ mode: "MANUAL" }), opp],
    ["STRATEGY_NOT_ACTIVE", strategy({ status: "PAUSED" }), opp],
    ["NO_EXECUTOR", strategy({ executorAddress: null }), opp],
    ["NETWORK_NOT_ALLOWED", strategy(), { ...opp, chainId: 8_453 }],
    [
      "TOKEN_NOT_ALLOWED",
      strategy(),
      { ...opp, tokens: [...opp.tokens, "0x00000000000000000000000000000000000000cc"] },
    ],
    ["DEX_NOT_ALLOWED", strategy(), { ...opp, dexes: ["sushiswap-v2"] }],
    ["BELOW_MIN_PROFIT", strategy(), { ...opp, netProfitUsd: "4.999999" }],
    ["BELOW_MIN_PROFIT", strategy(), { ...opp, netProfitUsd: null }],
    ["ABOVE_MAX_TRADE", strategy(), { ...opp, amountIn: 1_001n }],
  ] satisfies Array<[string, StrategyView, typeof opp]>)("refuses %s", (code, s, o) => {
    expect(precheck(s, o)).toBe(code);
  });
  it("treats an empty DEX list as 'any DEX'", () => {
    expect(precheck(strategy({}, { allowedDexes: [] }), { ...opp, dexes: ["curve"] })).toBeNull();
  });
});

describe("compareDecimal", () => {
  it("compares exactly, no floats", () => {
    expect(compareDecimal("0.1", "0.10")).toBe(0);
    expect(compareDecimal("10", "9.999999999999999999")).toBe(1);
    expect(compareDecimal("-1", "0")).toBe(-1);
    expect(compareDecimal("123456789012345678901234567890.5", "123456789012345678901234567890.4")).toBe(1);
  });
});

const redisWith = (v: string | null) => ({ get: async () => v }) as unknown as Redis; // oxlint-disable-line typescript/no-unsafe-type-assertion -- test double

describe("kill switch state", () => {
  it("is off when unset, parsed when set, and fails safe (engaged) when unreadable", async () => {
    expect((await getKillSwitch(redisWith(null), "k")).enabled).toBe(false);
    expect(
      await getKillSwitch(
        redisWith(JSON.stringify({ enabled: true, reason: "incident", updatedAt: "t", updatedBy: "u" })),
        "k",
      ),
    ).toEqual({
      enabled: true,
      reason: "incident",
      updatedAt: "t",
      updatedBy: "u",
    });
    expect((await getKillSwitch(redisWith("{not json"), "k")).enabled).toBe(true);
  });
});
