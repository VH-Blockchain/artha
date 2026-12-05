import type { Db } from "../client";
import { Prisma } from "../generated/prisma/client";

/**
 * Realized-PnL analytics (P5.10). Only REALIZED profit records count (golden rule 3). USD sums are exact
 * NUMERIC aggregates returned as text (trim_scale: "42.25", not "42.250000000000000000"; Postgres ≥ 13). Moving these to materialized views is a Phase 7 optimization.
 */
export interface AnalyticsQuery {
  userId: string;
  period: "day" | "week" | "month";
  strategyId?: string | undefined;
  from: Date;
  to: Date;
}

export async function analytics(db: Db, q: AnalyticsQuery) {
  const strategy = q.strategyId ? Prisma.sql`AND te."strategyId" = ${q.strategyId}::uuid` : Prisma.empty;
  // Raw Date parameters lose their milliseconds in the pg adapter; pass exact ISO strings and convert to the
  // UTC wall-clock `timestamp(3)` Prisma stores.
  const from = Prisma.sql`(${q.from.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
  const to = Prisma.sql`(${q.to.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
  const range = Prisma.sql`AND pr."recordedAt" >= ${from} AND pr."recordedAt" < ${to}`;

  const buckets = await db.$queryRaw<Array<{ start: Date; trades: number; netProfitUsd: string; gasCostUsd: string }>>`
    SELECT date_trunc(${q.period}, pr."recordedAt") AS start,
           count(*)::int AS trades,
           trim_scale(coalesce(sum(pr."netProfitUsd"), 0))::text AS "netProfitUsd",
           trim_scale(coalesce(sum(pr."gasCostUsd"), 0))::text AS "gasCostUsd"
      FROM profit_records pr
      JOIN trade_executions te ON te.id = pr."executionId"
     WHERE te."userId" = ${q.userId}::uuid AND pr."resultKind" = 'REALIZED' ${strategy} ${range}
     GROUP BY 1 ORDER BY 1`;

  const [totals] = await db.$queryRaw<
    Array<{
      executions: number;
      confirmed: number;
      failed: number;
      netProfitUsd: string;
      gasCostUsd: string;
      volumeUsd: string;
    }>
  >`
    SELECT count(*)::int AS executions,
           count(*) FILTER (WHERE te.status = 'CONFIRMED')::int AS confirmed,
           count(*) FILTER (WHERE te.status IN ('REVERTED', 'FAILED', 'DROPPED'))::int AS failed,
           trim_scale(coalesce(sum(pr."netProfitUsd"), 0))::text AS "netProfitUsd",
           trim_scale(coalesce(sum(pr."gasCostUsd"), 0))::text AS "gasCostUsd",
           -- realized input × the start token's USD price implied at detection (netProfitUsd / netProfit)
           trim_scale(round(coalesce(sum(pr."amountIn" * o."netProfitUsd" / NULLIF(o."netProfit", 0)), 0), 18))::text AS "volumeUsd"
      FROM trade_executions te
      JOIN arbitrage_opportunities o ON o.id = te."opportunityId"
      LEFT JOIN profit_records pr ON pr."executionId" = te.id AND pr."resultKind" = 'REALIZED'
     WHERE te."userId" = ${q.userId}::uuid ${strategy}
       AND te."createdAt" >= ${from} AND te."createdAt" < ${to}`;

  // One row per (execution, dex) so a multi-hop trade counts once per DEX it touched.
  const byDex = await db.$queryRaw<Array<{ dex: string; trades: number; netProfitUsd: string }>>`
    SELECT x.dex, count(*)::int AS trades, trim_scale(coalesce(sum(x.np), 0))::text AS "netProfitUsd"
      FROM (SELECT DISTINCT te.id, d.key AS dex, pr."netProfitUsd" AS np
              FROM profit_records pr
              JOIN trade_executions te ON te.id = pr."executionId"
              JOIN arbitrage_routes ar ON ar."opportunityId" = te."opportunityId"
              JOIN dexes d ON d.id = ar."dexId"
             WHERE te."userId" = ${q.userId}::uuid AND pr."resultKind" = 'REALIZED' ${strategy} ${range}) x
     GROUP BY x.dex ORDER BY x.dex`;

  const byStrategy = await db.$queryRaw<Array<{ strategyId: string | null; trades: number; netProfitUsd: string }>>`
    SELECT te."strategyId"::text AS "strategyId", count(*)::int AS trades,
           trim_scale(coalesce(sum(pr."netProfitUsd"), 0))::text AS "netProfitUsd"
      FROM profit_records pr
      JOIN trade_executions te ON te.id = pr."executionId"
     WHERE te."userId" = ${q.userId}::uuid AND pr."resultKind" = 'REALIZED' ${strategy} ${range}
     GROUP BY te."strategyId" ORDER BY 2 DESC`;

  const t = totals ?? { executions: 0, confirmed: 0, failed: 0, netProfitUsd: "0", gasCostUsd: "0", volumeUsd: "0" };
  const settled = t.confirmed + t.failed;
  return {
    period: q.period,
    resultKind: "REALIZED" as const,
    buckets,
    totals: { ...t, successRate: settled === 0 ? 0 : t.confirmed / settled }, // float-ok: ratio for display
    byDex,
    byStrategy,
  };
}
