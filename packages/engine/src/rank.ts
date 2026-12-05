/**
 * Ranking (P3.13): net profit in USD (desc), then risk (asc), then hop count. Equivalent routes
 * (same pools, same direction, any rotation; see cycleKey) keep only their best entry.
 */
export interface Rankable {
  routeKey: string;
  netProfitUsd: bigint;
  riskScore: number;
  hops: number;
}

export function rankOpportunities<T extends Rankable>(items: readonly T[]): T[] {
  const best = new Map<string, T>();
  for (const it of items) {
    const cur = best.get(it.routeKey);
    if (!cur || compare(it, cur) < 0) best.set(it.routeKey, it);
  }
  return [...best.values()].toSorted(compare);
}

function compare(a: Rankable, b: Rankable): number {
  if (a.netProfitUsd !== b.netProfitUsd) return a.netProfitUsd > b.netProfitUsd ? -1 : 1;
  if (a.riskScore !== b.riskScore) return a.riskScore - b.riskScore;
  return a.hops - b.hops;
}
