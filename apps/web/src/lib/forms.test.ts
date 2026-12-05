import { describe, expect, it } from "vitest";
import { AUTOMATION_ACKNOWLEDGEMENTS } from "@arb/shared";
import {
  type StrategyWizard,
  strategyWizardSchema,
  terminalFormSchema,
  toRaw,
  wizardToConfig,
  wizardToOperatorLimits,
} from "./forms";
import { USDC, WETH } from "../test/fixtures";

const schema = terminalFormSchema(6);
const msg = (v: object) => {
  const r = schema.safeParse(v);
  return r.success ? null : r.error.issues.map((i) => i.message).join("; ");
};

describe("terminal form (Zod)", () => {
  it("accepts valid input", () => {
    expect(schema.safeParse({ amount: "1.5", slippageBps: "50", minProfitUsd: "1" }).success).toBe(true);
  });
  it("rejects zero, garbage, too many decimals and absurd slippage", () => {
    expect(msg({ amount: "0", slippageBps: "50", minProfitUsd: "1" })).toMatch(/greater than 0/);
    expect(msg({ amount: "1e3", slippageBps: "50", minProfitUsd: "1" })).toMatch(/number like/);
    expect(msg({ amount: "1.1234567", slippageBps: "50", minProfitUsd: "1" })).toMatch(/at most 6 decimals/);
    expect(msg({ amount: "1", slippageBps: "5000", minProfitUsd: "1" })).toMatch(/At most 10%/);
    expect(msg({ amount: "1", slippageBps: "0.5", minProfitUsd: "1" })).toMatch(/whole bps/);
  });
  it("converts human amounts with string math", () => {
    expect(toRaw("1.000000000000000001", 18)).toBe("1000000000000000001");
    expect(toRaw("3050", 6)).toBe("3050000000");
  });
});

const base: StrategyWizard = {
  name: "Bot",
  mode: "AUTOMATED",
  chainId: 1,
  funding: "FLASH_BALANCER",
  tokens: [WETH, USDC],
  dexes: [],
  minNetProfitUsd: "5",
  maxTradeSize: "2",
  maxGasGwei: "40.5",
  maxGasSpendDaily: "0.05",
  maxSlippageBps: 50,
  dailySpendLimitUsd: "100",
  expiryDays: 30,
  acknowledgements: AUTOMATION_ACKNOWLEDGEMENTS.map(() => true),
};

const paths = (v: StrategyWizard) => {
  const r = strategyWizardSchema.safeParse(v);
  return r.success ? [] : r.error.issues.map((i) => i.path[0]);
};

describe("strategy wizard (Zod)", () => {
  it("automated: valid with tokens, non-wallet funding and every acknowledgement", () => {
    expect(strategyWizardSchema.safeParse(base).success).toBe(true);
  });
  it("automated: wallet funding, no tokens, or a missing acknowledgement are refused", () => {
    expect(paths({ ...base, funding: "USER" })).toContain("funding");
    expect(paths({ ...base, tokens: [] })).toContain("tokens");
    expect(paths({ ...base, acknowledgements: [true, false, true] })).toContain("acknowledgements");
    expect(paths({ ...base, expiryDays: 365 })).toContain("expiryDays");
    expect(paths({ ...base, maxTradeSize: "1.1234567" })).toContain("maxTradeSize"); // USDC has 6 decimals
  });
  it("semi-auto needs no acknowledgements", () => {
    expect(
      strategyWizardSchema.safeParse({ ...base, mode: "SEMI_AUTO", funding: "USER", tokens: [], acknowledgements: [] })
        .success,
    ).toBe(true);
  });
  it("maps to the API config (raw units) and on-chain operator limits", () => {
    expect(wizardToConfig(base)).toEqual({
      minNetProfitUsd: "5",
      maxTradeSize: "2000000000000000000",
      maxGasPriceWei: "40500000000",
      maxGasSpendDaily: "50000000000000000",
      maxSlippageBps: 50,
      dailySpendLimitUsd: "100",
      allowedTokens: [WETH.address, USDC.address],
      allowedDexes: [],
      allowedNetworks: [1],
      useFlashLoan: true,
    });
    const l = wizardToOperatorLimits(base, 1_000n);
    expect(l.expiry).toBe(1_000n + 30n * 86_400n);
    expect(l.tokens).toEqual([
      { token: WETH.address, maxTradeSize: 2_000_000_000_000_000_000n, dailyCap: 20_000_000_000_000_000_000n },
      { token: USDC.address, maxTradeSize: 2_000_000n, dailyCap: 20_000_000n },
    ]);
  });
});
