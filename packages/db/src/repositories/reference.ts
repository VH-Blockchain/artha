import type { Db } from "../client";
import type { OpportunityStatus, OpportunityType, Prisma } from "../generated/prisma/client";
import { dbAddress, fromDbAmount, fromDbUsd, toDbUsd } from "../money";

/** Read side of the API (P5.4–P5.5): cursor pagination (id cursor + stable order, limit + 1 to detect more). */
interface PageOpts {
  cursor?: string | undefined;
  limit: number;
}

function pageOf<T extends { id: string }>(rows: T[], limit: number) {
  const more = rows.length > limit;
  const items = rows.slice(0, limit);
  return { items, nextCursor: more ? (items.at(-1)?.id ?? null) : null };
}

const cursorArgs = (p: PageOpts) => ({ take: p.limit + 1, ...(p.cursor ? { cursor: { id: p.cursor }, skip: 1 } : {}) });

export async function listDexes(db: Db, q: PageOpts & { chainId?: number | undefined }) {
  const rows = await db.dex.findMany({
    where: q.chainId === undefined ? {} : { networkId: q.chainId },
    orderBy: [{ networkId: "asc" }, { id: "asc" }],
    ...cursorArgs(q),
  });
  return pageOf(rows, q.limit);
}

export async function listTokens(db: Db, q: PageOpts & { chainId?: number | undefined; token?: string | undefined }) {
  const rows = await db.token.findMany({
    where: {
      ...(q.chainId === undefined ? {} : { networkId: q.chainId }),
      ...(q.token ? { address: dbAddress(q.token) } : {}),
    },
    orderBy: [{ networkId: "asc" }, { id: "asc" }],
    ...cursorArgs(q),
  });
  return pageOf(rows, q.limit);
}

export async function listPools(
  db: Db,
  q: PageOpts & { chainId?: number | undefined; dex?: string | undefined; token?: string | undefined },
) {
  const token = q.token ? dbAddress(q.token) : undefined;
  const rows = await db.pool.findMany({
    where: {
      isDemo: false,
      ...(q.chainId === undefined ? {} : { networkId: q.chainId }),
      ...(q.dex ? { dex: { key: q.dex } } : {}),
      ...(token ? { OR: [{ token0: { address: token } }, { token1: { address: token } }] } : {}),
    },
    orderBy: [{ networkId: "asc" }, { id: "asc" }],
    include: {
      dex: { select: { key: true } },
      token0: { select: { address: true, symbol: true, decimals: true } },
      token1: { select: { address: true, symbol: true, decimals: true } },
    },
    ...cursorArgs(q),
  });
  return pageOf(rows, q.limit);
}

// ───────────────────────────── opportunities ─────────────────────────────

const tokenSel = { select: { address: true, symbol: true, decimals: true } } as const;
const oppInclude = {
  startToken: tokenSel,
  routes: {
    orderBy: { hopIndex: "asc" },
    include: {
      pool: { select: { address: true } },
      dex: { select: { key: true } },
      tokenIn: tokenSel,
      tokenOut: tokenSel,
    },
  },
} as const satisfies Prisma.ArbitrageOpportunityInclude;

type OppRow = Prisma.ArbitrageOpportunityGetPayload<{ include: typeof oppInclude }>;

function routeOf(o: OppRow) {
  return o.routes.map((r) => ({
    hopIndex: r.hopIndex,
    pool: r.pool.address,
    dex: r.dex.key,
    tokenIn: r.tokenIn,
    tokenOut: r.tokenOut,
    amountIn: fromDbAmount(r.amountIn),
    expectedOut: fromDbAmount(r.expectedOut),
    minOut: fromDbAmount(r.minOut),
    feeBps: r.feeBps,
  }));
}

function breakdownString(o: OppRow, key: string): string | null {
  const b = o.breakdown;
  if (typeof b !== "object" || b === null || Array.isArray(b)) return null;
  const v = (b as Record<string, unknown>)[key]; // oxlint-disable-line typescript/no-unsafe-type-assertion -- JSON object checked above
  return typeof v === "string" && /^-?\d+(\.\d{1,18})?$/.test(v) ? v : null;
}

export function toOpportunitySummary(o: OppRow) {
  return {
    id: o.id,
    chainId: o.networkId,
    type: o.type,
    status: o.status,
    resultKind: o.resultKind === "REALIZED" ? ("ESTIMATED" as const) : o.resultKind,
    isDemo: o.isDemo,
    startToken: o.startToken,
    amountIn: fromDbAmount(o.amountIn),
    expectedOut: fromDbAmount(o.expectedOut),
    grossProfit: fromDbAmount(o.grossProfit),
    netProfit: fromDbAmount(o.netProfit),
    netProfitUsd: fromDbUsd(o.netProfitUsd),
    gasCostUsd: fromDbUsd(o.gasCostUsd),
    profitBps: o.profitBps,
    priceImpactBps: o.priceImpactBps,
    riskScore: o.riskScore,
    hops: o.routes.length,
    dexes: [...new Set(o.routes.map((r) => r.dex.key))],
    minLiquidityUsd: breakdownString(o, "minLiquidityUsd"),
    route: routeOf(o),
    blockNumber: o.blockNumber,
    detectedAt: o.detectedAt,
    expiresAt: o.expiresAt,
  };
}

export function toOpportunityDetail(o: OppRow) {
  return {
    ...toOpportunitySummary(o),
    breakdown:
      typeof o.breakdown === "object" && o.breakdown !== null && !Array.isArray(o.breakdown)
        ? (o.breakdown as Record<string, unknown>) // oxlint-disable-line typescript/no-unsafe-type-assertion -- JSON object checked above
        : {},
    flashLoanFee: fromDbAmount(o.flashLoanFee),
    gasCostNative: fromDbAmount(o.gasCostNative),
    slippageBps: o.slippageBps,
  };
}

export interface OpportunityQuery extends PageOpts {
  chainId?: number | undefined;
  minProfitUsd?: string | undefined;
  type?: OpportunityType | undefined;
  status: OpportunityStatus;
  token?: string | undefined;
  dex?: string | undefined;
  sort: "profit" | "recent" | "risk";
  includeDemo: boolean;
}

export async function queryOpportunities(db: Db, q: OpportunityQuery) {
  const token = q.token ? dbAddress(q.token) : undefined;
  const where: Prisma.ArbitrageOpportunityWhereInput = {
    status: q.status,
    ...(q.includeDemo ? {} : { isDemo: false }),
    ...(q.chainId === undefined ? {} : { networkId: q.chainId }),
    ...(q.type ? { type: q.type } : {}),
    ...(q.minProfitUsd ? { netProfitUsd: { gte: toDbUsd(q.minProfitUsd) } } : {}),
    ...(token ? { routes: { some: { OR: [{ tokenIn: { address: token } }, { tokenOut: { address: token } }] } } } : {}),
    ...(q.dex ? { routes: { some: { dex: { key: q.dex } } } } : {}),
  };
  const orderBy: Prisma.ArbitrageOpportunityOrderByWithRelationInput[] =
    q.sort === "recent"
      ? [{ detectedAt: "desc" }, { id: "desc" }]
      : q.sort === "risk"
        ? [{ riskScore: "asc" }, { id: "desc" }]
        : [{ netProfitUsd: { sort: "desc", nulls: "last" } }, { id: "desc" }];
  const rows = await db.arbitrageOpportunity.findMany({ where, orderBy, include: oppInclude, ...cursorArgs(q) });
  const page = pageOf(rows, q.limit);
  return { items: page.items.map(toOpportunitySummary), nextCursor: page.nextCursor };
}

export async function getOpportunityDetail(db: Db, id: string) {
  const row = await db.arbitrageOpportunity.findUnique({ where: { id }, include: oppInclude });
  return row ? toOpportunityDetail(row) : null;
}

/** Summaries for WS fan-out (ids from the engine's opps:{chainId} message). */
export async function getOpportunitySummaries(db: Db, ids: string[]) {
  if (!ids.length) return [];
  const rows = await db.arbitrageOpportunity.findMany({ where: { id: { in: ids } }, include: oppInclude });
  return rows.map(toOpportunitySummary);
}

/** Pools, dexes and tokens of one opportunity, for re-simulation (P5.6). */
export async function getOpportunityForSimulation(db: Db, id: string) {
  return db.arbitrageOpportunity.findUnique({
    where: { id },
    include: {
      startToken: true,
      routes: {
        orderBy: { hopIndex: "asc" },
        include: { pool: { include: { dex: true, token0: true, token1: true } }, tokenIn: true, tokenOut: true },
      },
    },
  });
}
