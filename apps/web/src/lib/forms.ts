import { parseUnits } from "viem";
import { z } from "zod";
import { toAddress } from "./address";
import { AddressSchema, AUTOMATION_ACKNOWLEDGEMENTS, type StrategyConfig } from "@arb/shared";

/**
 * Form validation (P6.9/P6.10). Users type human decimals ("1.5"); they become raw base-unit strings with
 * viem's parseUnits (string math). Schemas are exported so the rules are unit-tested without rendering.
 */
const DECIMAL = /^\d+(\.\d+)?$/;
export const decimalString = (label: string) => z.string().trim().regex(DECIMAL, `${label} must be a number like 1.5`);

/** Human amount → raw units, rejecting more fractional digits than the token has. */
export function toRaw(value: string, decimals: number): string {
  const [, frac = ""] = value.split(".");
  if (frac.length > decimals) throw new Error(`at most ${decimals} decimals`);
  return parseUnits(value, decimals).toString();
}

export const terminalFormSchema = (decimals: number) =>
  z
    .object({
      amount: decimalString("Amount"),
      slippageBps: z.coerce
        .number()
        .int("Slippage must be whole bps")
        .min(1, "At least 1 bp")
        .max(1_000, "At most 10% (1000 bps)"),
      minProfitUsd: decimalString("Minimum profit"),
    })
    .superRefine((v, ctx) => {
      try {
        if (BigInt(toRaw(v.amount, decimals)) === 0n)
          ctx.addIssue({ code: "custom", path: ["amount"], message: "Amount must be greater than 0" });
      } catch (e) {
        ctx.addIssue({
          code: "custom",
          path: ["amount"],
          message: `Amount: ${e instanceof Error ? e.message : "invalid"}`,
        });
      }
    });
export type TerminalForm = z.infer<ReturnType<typeof terminalFormSchema>>;

/** Strategy wizard (P6.10). Human units in, StrategyConfig (raw units) + on-chain operator limits out. */
export const strategyWizardSchema = z
  .object({
    name: z.string().trim().min(1, "Name is required").max(80),
    mode: z.enum(["MANUAL", "SEMI_AUTO", "AUTOMATED"]),
    chainId: z.coerce.number().int().positive("Choose a network"),
    funding: z.enum(["USER", "INTERNAL", "FLASH_BALANCER", "FLASH_AAVE"]),
    tokens: z.array(z.object({ address: AddressSchema, symbol: z.string(), decimals: z.number().int() })),
    dexes: z.array(z.string()),
    minNetProfitUsd: decimalString("Minimum net profit"),
    maxTradeSize: decimalString("Max trade size"),
    maxGasGwei: decimalString("Max gas price"),
    maxGasSpendDaily: decimalString("Daily gas budget"),
    maxSlippageBps: z.coerce.number().int().min(1).max(1_000),
    dailySpendLimitUsd: decimalString("Daily spend limit"),
    expiryDays: z.coerce.number().int().min(1, "At least 1 day").max(90, "At most 90 days"),
    acknowledgements: z.array(z.boolean()),
  })
  .superRefine((v, ctx) => {
    if (v.mode === "AUTOMATED") {
      if (v.funding === "USER")
        ctx.addIssue({
          code: "custom",
          path: ["funding"],
          message: "Automated strategies can't use your wallet directly.",
        });
      if (v.tokens.length === 0)
        ctx.addIssue({
          code: "custom",
          path: ["tokens"],
          message: "Choose at least one token the operator may trade.",
        });
      if (v.acknowledgements.length !== AUTOMATION_ACKNOWLEDGEMENTS.length || v.acknowledgements.some((a) => !a)) {
        ctx.addIssue({
          code: "custom",
          path: ["acknowledgements"],
          message: "Tick every acknowledgement to continue.",
        });
      }
    }
    for (const t of v.tokens) {
      try {
        toRaw(v.maxTradeSize, t.decimals);
      } catch {
        ctx.addIssue({ code: "custom", path: ["maxTradeSize"], message: `Too many decimals for ${t.symbol}` });
      }
    }
  });
export type StrategyWizard = z.infer<typeof strategyWizardSchema>;

/** The API body config (raw units; maxTradeSize is in the first token's units, D10). */
export function wizardToConfig(w: StrategyWizard): StrategyConfig {
  const first = w.tokens[0];
  return {
    minNetProfitUsd: w.minNetProfitUsd,
    maxTradeSize: first ? toRaw(w.maxTradeSize, first.decimals) : toRaw(w.maxTradeSize, 18),
    maxGasPriceWei: toRaw(w.maxGasGwei, 9),
    maxGasSpendDaily: toRaw(w.maxGasSpendDaily, 18),
    maxSlippageBps: w.maxSlippageBps,
    dailySpendLimitUsd: w.dailySpendLimitUsd,
    allowedTokens: w.tokens.map((t) => t.address),
    allowedDexes: w.dexes,
    allowedNetworks: [w.chainId],
    useFlashLoan: w.funding === "FLASH_BALANCER" || w.funding === "FLASH_AAVE",
  };
}

/** ArbExecutor.setOperator limits (ADR-010): per token max trade size and a daily cap of 10 × that. */
export function wizardToOperatorLimits(w: StrategyWizard, nowSec: bigint) {
  return {
    expiry: nowSec + BigInt(w.expiryDays) * 86_400n,
    tokens: w.tokens.map((t) => {
      const max = BigInt(toRaw(w.maxTradeSize, t.decimals));
      return { token: toAddress(t.address), maxTradeSize: max, dailyCap: max * 10n };
    }),
  };
}
