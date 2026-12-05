import type { Db } from "../client";
import type { OpportunityStatus, OpportunityType, Prisma, ResultKind } from "../generated/prisma/client";
import { fromDbAmount, fromDbUsd, toDbAmount, toDbUsd } from "../money";

/** Domain shape: raw amounts as bigint, USD as decimal strings, never floats (golden rule 1). */
export interface NewOpportunity {
  networkId: number;
  type: OpportunityType;
  startTokenId: string;
  amountIn: bigint;
  expectedOut: bigint;
  grossProfit: bigint;
  gasCostNative: bigint;
  gasCostUsd?: string;
  flashLoanFee?: bigint;
  netProfit: bigint;
  netProfitUsd?: string;
  profitBps: number;
  slippageBps: number;
  priceImpactBps: number;
  riskScore: number;
  /** Auditable cost breakdown: amounts as decimal strings (never floats). */
  breakdown: Prisma.InputJsonObject;
  blockNumber: bigint;
  /** ESTIMATED / SIMULATED, or DEMO (then isDemo must be true). Never REALIZED. */
  resultKind: Exclude<ResultKind, "REALIZED">;
  isDemo: boolean;
  expiresAt: Date;
  routes: Array<{
    poolId: string;
    dexId: string;
    tokenInId: string;
    tokenOutId: string;
    amountIn: bigint;
    expectedOut: bigint;
    minOut: bigint;
    feeBps: number;
  }>;
}

function checkOpportunity(o: NewOpportunity): void {
  // Also enforced by CHECK constraints; failing here gives a clearer error (golden rule 3, ADR-015).
  if (o.isDemo !== (o.resultKind === "DEMO")) throw new Error("isDemo must be true exactly when resultKind is DEMO");
  if (o.routes.length === 0) throw new Error("an opportunity needs at least one route hop");
}

function opportunityFields(o: NewOpportunity) {
  return {
    networkId: o.networkId,
    type: o.type,
    startTokenId: o.startTokenId,
    amountIn: toDbAmount(o.amountIn),
    expectedOut: toDbAmount(o.expectedOut),
    grossProfit: toDbAmount(o.grossProfit),
    gasCostNative: toDbAmount(o.gasCostNative),
    gasCostUsd: o.gasCostUsd === undefined ? null : toDbUsd(o.gasCostUsd),
    flashLoanFee: toDbAmount(o.flashLoanFee ?? 0n),
    netProfit: toDbAmount(o.netProfit),
    netProfitUsd: o.netProfitUsd === undefined ? null : toDbUsd(o.netProfitUsd),
    profitBps: o.profitBps,
    slippageBps: o.slippageBps,
    priceImpactBps: o.priceImpactBps,
    riskScore: o.riskScore,
    breakdown: o.breakdown,
    blockNumber: o.blockNumber,
    resultKind: o.resultKind,
    isDemo: o.isDemo,
    expiresAt: o.expiresAt,
  };
}

function routeRows(o: NewOpportunity) {
  return o.routes.map((r, hopIndex) => ({
    hopIndex,
    poolId: r.poolId,
    dexId: r.dexId,
    tokenInId: r.tokenInId,
    tokenOutId: r.tokenOutId,
    amountIn: toDbAmount(r.amountIn),
    expectedOut: toDbAmount(r.expectedOut),
    minOut: toDbAmount(r.minOut),
    feeBps: r.feeBps,
  }));
}

/**
 * Engine write path (P3.15): while the same route (routeKey) stays profitable, its ACTIVE row is
 * refreshed in place (numbers, block, expiry, hops) instead of inserting a row per block.
 */
export async function upsertActiveOpportunity(
  db: Db,
  o: NewOpportunity & { routeKey: string },
): Promise<{ id: string; created: boolean }> {
  checkOpportunity(o);
  if (o.isDemo) throw new Error("engine opportunities are never demo rows");
  return db.$transaction(async (tx) => {
    const existing = await tx.arbitrageOpportunity.findFirst({
      where: { networkId: o.networkId, routeKey: o.routeKey, status: "ACTIVE", isDemo: false },
      select: { id: true },
    });
    if (existing) {
      await tx.arbitrageRoute.deleteMany({ where: { opportunityId: existing.id } });
      await tx.arbitrageOpportunity.update({
        where: { id: existing.id },
        data: { ...opportunityFields(o), routes: { create: routeRows(o) } },
      });
      return { id: existing.id, created: false };
    }
    const row = await tx.arbitrageOpportunity.create({
      data: { ...opportunityFields(o), routeKey: o.routeKey, routes: { create: routeRows(o) } },
      select: { id: true },
    });
    return { id: row.id, created: true };
  });
}

/** P3.12: ACTIVE rows priced before `minValidBlock` become EXPIRED. Returns their ids. */
export async function expireStaleOpportunities(db: Db, networkId: number, minValidBlock: bigint): Promise<string[]> {
  const stale = await db.arbitrageOpportunity.findMany({
    where: { networkId, status: "ACTIVE", isDemo: false, blockNumber: { lt: minValidBlock } },
    select: { id: true },
  });
  if (!stale.length) return [];
  const ids = stale.map((r) => r.id);
  await db.arbitrageOpportunity.updateMany({
    where: { id: { in: ids }, status: "ACTIVE" },
    data: { status: "EXPIRED" },
  });
  return ids;
}

export async function createOpportunity(db: Db, o: NewOpportunity): Promise<string> {
  checkOpportunity(o);
  const row = await db.arbitrageOpportunity.create({
    data: { ...opportunityFields(o), routes: { create: routeRows(o) } },
    select: { id: true },
  });
  return row.id;
}

export interface ListOpportunitiesQuery {
  networkId?: number;
  status?: OpportunityStatus;
  includeDemo?: boolean;
  limit?: number;
}

/** Most profitable first (USD is display-only; ordering by it is fine, deciding by it is not). */
export async function listOpportunities(db: Db, q: ListOpportunitiesQuery = {}) {
  const rows = await db.arbitrageOpportunity.findMany({
    where: {
      ...(q.networkId === undefined ? {} : { networkId: q.networkId }),
      status: q.status ?? "ACTIVE",
      ...(q.includeDemo ? {} : { isDemo: false }),
    },
    orderBy: [{ netProfitUsd: { sort: "desc", nulls: "last" } }, { detectedAt: "desc" }],
    take: Math.min(q.limit ?? 50, 200),
    include: { routes: { orderBy: { hopIndex: "asc" } }, startToken: true },
  });
  // Fresh objects on purpose: amount fields change type (Decimal → bigint), so rows can't be mutated in place.
  // oxlint-disable-next-line no-map-spread
  return rows.map((r) => ({
    ...r,
    amountIn: fromDbAmount(r.amountIn),
    expectedOut: fromDbAmount(r.expectedOut),
    grossProfit: fromDbAmount(r.grossProfit),
    gasCostNative: fromDbAmount(r.gasCostNative),
    gasCostUsd: fromDbUsd(r.gasCostUsd),
    flashLoanFee: fromDbAmount(r.flashLoanFee),
    netProfit: fromDbAmount(r.netProfit),
    netProfitUsd: fromDbUsd(r.netProfitUsd),
    // oxlint-disable-next-line no-map-spread -- same reason: Decimal → bigint per hop
    routes: r.routes.map((h) => ({
      ...h,
      amountIn: fromDbAmount(h.amountIn),
      expectedOut: fromDbAmount(h.expectedOut),
      minOut: fromDbAmount(h.minOut),
    })),
  }));
}

/** ACTIVE → EXPIRED once past expiresAt. Returns the number of rows changed. */
export async function expireOpportunities(db: Db, now: Date = new Date()): Promise<number> {
  const r = await db.arbitrageOpportunity.updateMany({
    where: { status: "ACTIVE", expiresAt: { lte: now } },
    data: { status: "EXPIRED" },
  });
  return r.count;
}

/** Removes seeded demo rows (ADR-015), e.g. before a real run. */
export async function deleteDemoOpportunities(db: Db): Promise<number> {
  return (await db.arbitrageOpportunity.deleteMany({ where: { isDemo: true } })).count;
}
