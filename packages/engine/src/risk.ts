import type { HopResult } from "./simulate";

/**
 * RiskScorer (P3.11): 0 (safest) to 100, with a reason for every point. It does not decide
 * profitability. It orders and filters opportunities, and the UI shows the reasons.
 */
export interface TokenRisk {
  /** On the registry allowlist (else it passed TokenSafetyService). */
  allowlisted: boolean;
  blacklistable: boolean;
  upgradeableProxy: boolean;
}

export interface RiskInput {
  hops: readonly HopResult[];
  /** In-range liquidity of each hop's pool, USD 1e18. */
  poolLiquidityUsd: readonly bigint[];
  /** Keyed by lowercase token address. Missing entries count as not allowlisted. */
  tokens: ReadonlyMap<string, TokenRisk>;
  currentBlock: bigint;
  /** Blocks since each pool was first indexed (unknown = undefined). */
  poolAgeBlocks?: readonly (bigint | undefined)[];
  /** Recent absolute price move of the route's pools, bps (unknown = undefined). */
  volatilityBps?: number;
}

export interface RiskReason {
  code: string;
  points: number;
  detail: string;
}

export interface RiskScore {
  score: number;
  reasons: RiskReason[];
}

const USD = 10n ** 18n;

export function scoreRisk(i: RiskInput): RiskScore {
  const reasons: RiskReason[] = [];
  const add = (code: string, points: number, detail: string) => {
    if (points > 0) reasons.push({ code, points, detail });
  };

  const n = i.hops.length;
  add("HOPS", n <= 2 ? 0 : n === 3 ? 10 : 20, `${n} hops`);

  const minLiq = i.poolLiquidityUsd.reduce((m, v) => (v < m ? v : m), i.poolLiquidityUsd[0] ?? 0n);
  const liqPts = minLiq < 100_000n * USD ? 25 : minLiq < 500_000n * USD ? 15 : minLiq < 2_000_000n * USD ? 5 : 0;
  add("THIN_POOL", liqPts, `smallest pool ≈ $${minLiq / USD}`);

  const impact = i.hops.reduce((s, h) => s + h.priceImpactBps, 0);
  add("PRICE_IMPACT", impact > 100 ? 20 : impact > 30 ? 10 : impact > 10 ? 5 : 0, `total price impact ${impact} bps`);

  const tokens = new Set(i.hops.flatMap((h) => [h.tokenIn.toLowerCase(), h.tokenOut.toLowerCase()]));
  for (const t of tokens) {
    const r = i.tokens.get(t);
    if (!r?.allowlisted) add("UNLISTED_TOKEN", 20, `${t} is not allowlisted (passed safety checks only)`);
    if (r?.blacklistable) add("BLACKLISTABLE_TOKEN", 3, `${t} can freeze holders`);
    if (r?.upgradeableProxy) add("UPGRADEABLE_TOKEN", 2, `${t} is an upgradeable proxy`);
  }

  i.poolAgeBlocks?.forEach((age, k) => {
    if (age !== undefined && age < 7_200n) add("NEW_POOL", 10, `hop ${k} pool indexed ${age} blocks ago`);
  });

  const oldest = i.hops.reduce((m, h) => (h.stateBlock < m ? h.stateBlock : m), i.currentBlock);
  const behind = i.currentBlock - oldest;
  if (behind > 0n) add("STALE_STATE", behind > 4n ? 20 : 5 * Number(behind), `state ${behind} blocks old`); // float-ok: ≤ 4 blocks → points

  const vol = i.volatilityBps;
  if (vol !== undefined) add("VOLATILE", vol > 200 ? 15 : vol > 50 ? 5 : 0, `recent move ${vol} bps`);

  i.hops.forEach((h, k) => {
    const m = h.v3WindowMarginWords;
    if (m !== null)
      add("TICK_WINDOW", m <= 0 ? 15 : m === 1 ? 5 : 0, `hop ${k} ends ${m} bitmap words from the fetched edge`);
  });

  const score = Math.min(
    100,
    reasons.reduce((s, r) => s + r.points, 0),
  );
  return { score, reasons };
}
