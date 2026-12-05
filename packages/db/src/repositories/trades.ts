import type { Db } from "../client";
import type { ExecutionMode, ExecutionStatus, FundingMode, SubmittedVia } from "../generated/prisma/client";
import { dbAddress, fromDbAmountOrNull, fromDbUsd, toDbAmount } from "../money";

/** Trade executions and their transactions (P5.7–P5.8). */

const tokenSel = { select: { address: true, symbol: true, decimals: true } } as const;
const tradeInclude = {
  transactions: { orderBy: { createdAt: "asc" } },
  profit: true,
  opportunity: {
    select: {
      networkId: true,
      startToken: tokenSel,
      routes: {
        orderBy: { hopIndex: "asc" },
        select: { dex: { select: { key: true } }, tokenIn: { select: { symbol: true } } },
      },
    },
  },
} as const;

type TradeRow = NonNullable<Awaited<ReturnType<typeof findTrade>>>;

function findTrade(db: Db, userId: string, id: string) {
  return db.tradeExecution.findFirst({ where: { id, userId }, include: tradeInclude });
}

export function toTradeView(t: TradeRow) {
  return {
    id: t.id,
    opportunityId: t.opportunityId,
    strategyId: t.strategyId,
    mode: t.mode,
    fundingMode: t.fundingMode,
    status: t.status,
    simulatedOut: fromDbAmountOrNull(t.simulatedOut),
    simulatedProfit: fromDbAmountOrNull(t.simulatedProfit),
    errorReason: t.errorReason,
    chainId: t.opportunity.networkId,
    startToken: t.opportunity.startToken,
    route: {
      tokens: t.opportunity.routes.map((r) => r.tokenIn.symbol),
      dexes: t.opportunity.routes.map((r) => r.dex.key),
    },
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    transactions: t.transactions.map((x) => ({
      hash: x.hash,
      chainId: x.networkId,
      status: x.status,
      blockNumber: x.blockNumber,
      gasUsed: fromDbAmountOrNull(x.gasUsed),
    })),
    profit: t.profit
      ? {
          resultKind: "REALIZED" as const,
          amountIn: fromDbAmountOrNull(t.profit.amountIn) ?? 0n,
          amountOut: fromDbAmountOrNull(t.profit.amountOut) ?? 0n,
          gasCostNative: fromDbAmountOrNull(t.profit.gasCostNative) ?? 0n,
          gasCostUsd: fromDbUsd(t.profit.gasCostUsd),
          flashLoanFee: fromDbAmountOrNull(t.profit.flashLoanFee) ?? 0n,
          netProfit: fromDbAmountOrNull(t.profit.netProfit) ?? 0n,
          netProfitUsd: fromDbUsd(t.profit.netProfitUsd),
        }
      : null,
  };
}
export type TradeView = ReturnType<typeof toTradeView>;

/** A MANUAL/SEMI_AUTO execution awaiting the wallet's signature (P5.7). */
export async function createTradeExecution(
  db: Db,
  t: {
    userId: string;
    opportunityId: string;
    strategyId?: string | undefined;
    mode: ExecutionMode;
    fundingMode: FundingMode;
    simulatedOut?: bigint | undefined;
    simulatedProfit?: bigint | undefined;
  },
) {
  const row = await db.tradeExecution.create({
    include: tradeInclude,
    data: {
      userId: t.userId,
      opportunityId: t.opportunityId,
      strategyId: t.strategyId ?? null,
      mode: t.mode,
      fundingMode: t.fundingMode,
      status: "PENDING_SIGNATURE",
      simulatedOut: t.simulatedOut === undefined ? null : toDbAmount(t.simulatedOut),
      simulatedProfit: t.simulatedProfit === undefined ? null : toDbAmount(t.simulatedProfit),
    },
  });
  return toTradeView(row);
}

export async function getTrade(db: Db, userId: string, id: string): Promise<TradeView | null> {
  const t = await findTrade(db, userId, id);
  return t ? toTradeView(t) : null;
}

export async function listTrades(
  db: Db,
  userId: string,
  q: {
    cursor?: string | undefined;
    limit: number;
    status?: ExecutionStatus | undefined;
    strategyId?: string | undefined;
  },
) {
  const rows = await db.tradeExecution.findMany({
    where: { userId, ...(q.status ? { status: q.status } : {}), ...(q.strategyId ? { strategyId: q.strategyId } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: q.limit + 1,
    ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    include: tradeInclude,
  });
  const more = rows.length > q.limit;
  const items = rows.slice(0, q.limit).map(toTradeView);
  return { items, nextCursor: more ? (items.at(-1)?.id ?? null) : null };
}

/**
 * The wallet signed and broadcast: record the transaction (PENDING) and move the execution to SUBMITTED.
 * Only from PENDING_SIGNATURE, so a hash can't be attached twice.
 */
export async function attachTransaction(
  db: Db,
  userId: string,
  executionId: string,
  tx: { networkId: number; hash: string; from: string; to: string; nonce: bigint; gasLimit: bigint; via: SubmittedVia },
): Promise<TradeView | null> {
  return db.$transaction(async (t) => {
    const moved = await t.tradeExecution.updateMany({
      where: { id: executionId, userId, status: "PENDING_SIGNATURE" },
      data: { status: "SUBMITTED" },
    });
    if (moved.count !== 1) return null;
    await t.transaction.create({
      data: {
        executionId,
        networkId: tx.networkId,
        hash: tx.hash.toLowerCase(),
        from: dbAddress(tx.from),
        to: dbAddress(tx.to),
        nonce: tx.nonce,
        gasLimit: toDbAmount(tx.gasLimit),
        status: "PENDING",
        submittedVia: tx.via,
      },
    });
    const row = await t.tradeExecution.findFirstOrThrow({ where: { id: executionId }, include: tradeInclude });
    return toTradeView(row);
  });
}
