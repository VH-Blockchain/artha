import type { OpportunitySummary } from "@arb/shared";
import type { StrategyView } from "@arb/db";

/**
 * Static strategy limits checked before an automated job is even queued (P5.7). The execution worker
 * repeats the full RiskManagementService check at the latest block (P5.14), so this is a fast refusal,
 * not the final word.
 */
export type PrecheckFailure =
  | "STRATEGY_NOT_ACTIVE"
  | "NOT_AUTOMATED"
  | "NETWORK_NOT_ALLOWED"
  | "TOKEN_NOT_ALLOWED"
  | "DEX_NOT_ALLOWED"
  | "BELOW_MIN_PROFIT"
  | "ABOVE_MAX_TRADE"
  | "NO_EXECUTOR";

export function precheck(
  s: StrategyView,
  o: Pick<OpportunitySummary, "chainId" | "dexes" | "netProfitUsd"> & { tokens: string[]; amountIn: bigint },
): PrecheckFailure | null {
  if (s.mode !== "AUTOMATED") return "NOT_AUTOMATED";
  if (s.status !== "ACTIVE") return "STRATEGY_NOT_ACTIVE";
  if (!s.executorAddress) return "NO_EXECUTOR";
  const c = s.config;
  if (!c.allowedNetworks.includes(o.chainId)) return "NETWORK_NOT_ALLOWED";
  const tokens = new Set(c.allowedTokens.map((t) => t.toLowerCase()));
  if (o.tokens.some((t) => !tokens.has(t.toLowerCase()))) return "TOKEN_NOT_ALLOWED";
  if (c.allowedDexes.length && o.dexes.some((d) => !c.allowedDexes.includes(d))) return "DEX_NOT_ALLOWED";
  if (o.netProfitUsd === null || compareDecimal(o.netProfitUsd, c.minNetProfitUsd) < 0) return "BELOW_MIN_PROFIT";
  if (o.amountIn > c.maxTradeSize) return "ABOVE_MAX_TRADE";
  return null;
}

/** Exact comparison of two decimal strings (no floats). */
function scale18(x: string): bigint {
  const [i, f = ""] = x.replace("-", "").split(".");
  const v = BigInt(`${i}${f.padEnd(18, "0").slice(0, 18)}`);
  return x.startsWith("-") ? -v : v;
}

export function compareDecimal(a: string, b: string): number {
  const d = scale18(a) - scale18(b);
  return d === 0n ? 0 : d > 0n ? 1 : -1;
}
