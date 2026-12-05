import type { Db } from "../client";
import type { ExecutionStatus, FundingMode, SubmittedVia, TxStatus } from "../generated/prisma/client";
import { dbAddress, fromDbAmount, fromDbAmountOrNull, toDbAmount, toDbUsd } from "../money";
import { toStrategyView } from "./strategies";

/**
 * Automated execution & tx tracking (P5.15–P5.17). The order of writes is what makes the pipeline crash-safe:
 * the execution + transaction rows are recorded *before* the signed tx is broadcast, so a crash can never
 * leave a tx on-chain that the tracker doesn't know about; a re-delivered job finds the execution and stops.
 */

/** Strategy + owner wallet + current config, for the execution worker (no user scoping: system actor). */
export async function getStrategyForExecution(db: Db, strategyId: string) {
  const row = await db.tradingStrategy.findUnique({
    where: { id: strategyId },
    include: {
      configurations: { where: { isCurrent: true }, take: 1 },
      user: { select: { wallets: { where: { isPrimary: true }, select: { address: true }, take: 1 } } },
    },
  });
  if (!row) return null;
  const ownerAddress = row.user.wallets[0]?.address ?? null;
  return { ...toStrategyView(row), userId: row.userId, ownerAddress };
}
export type ExecutionStrategy = NonNullable<Awaited<ReturnType<typeof getStrategyForExecution>>>;

/** Idempotency (P5.17): one execution per (opportunity, strategy). */
export async function findExecution(db: Db, opportunityId: string, strategyId: string) {
  return db.tradeExecution.findFirst({ where: { opportunityId, strategyId }, select: { id: true, status: true } });
}

export async function recordFailedExecution(
  db: Db,
  e: { userId: string; strategyId: string; opportunityId: string; fundingMode: FundingMode; errorReason: string },
) {
  return db.tradeExecution.create({
    data: {
      userId: e.userId,
      strategyId: e.strategyId,
      opportunityId: e.opportunityId,
      mode: "AUTOMATED",
      fundingMode: e.fundingMode,
      status: "FAILED",
      errorReason: e.errorReason.slice(0, 500),
    },
    select: { id: true },
  });
}

/** Execution (SUBMITTED) + transaction (PENDING) in one transaction, written before the broadcast. */
export async function recordSubmission(
  db: Db,
  s: {
    userId: string;
    strategyId: string;
    opportunityId: string;
    fundingMode: FundingMode;
    simulatedOut: bigint;
    simulatedProfit: bigint;
    tx: {
      networkId: number;
      hash: string;
      from: string;
      to: string;
      nonce: bigint;
      gasLimit: bigint;
      via: SubmittedVia;
    };
  },
): Promise<{ executionId: string; transactionId: string }> {
  return db.$transaction(async (t) => {
    const exec = await t.tradeExecution.create({
      data: {
        userId: s.userId,
        strategyId: s.strategyId,
        opportunityId: s.opportunityId,
        mode: "AUTOMATED",
        fundingMode: s.fundingMode,
        status: "SUBMITTED",
        simulatedOut: toDbAmount(s.simulatedOut),
        simulatedProfit: toDbAmount(s.simulatedProfit),
      },
      select: { id: true },
    });
    const tx = await t.transaction.create({
      data: {
        executionId: exec.id,
        networkId: s.tx.networkId,
        hash: s.tx.hash.toLowerCase(),
        from: dbAddress(s.tx.from),
        to: dbAddress(s.tx.to),
        nonce: s.tx.nonce,
        gasLimit: toDbAmount(s.tx.gasLimit),
        status: "PENDING",
        submittedVia: s.tx.via,
      },
      select: { id: true },
    });
    return { executionId: exec.id, transactionId: tx.id };
  });
}

/** The broadcast itself failed: nothing reached the network. */
export async function markSubmissionFailed(db: Db, executionId: string, transactionId: string, reason: string) {
  await db.$transaction([
    db.transaction.update({ where: { id: transactionId }, data: { status: "DROPPED" } }),
    db.tradeExecution.update({
      where: { id: executionId },
      data: { status: "FAILED", errorReason: reason.slice(0, 500) },
    }),
  ]);
}

/** Every PENDING transaction on a chain (the tracker's work list; survives restarts by construction). */
export async function listPendingTransactions(db: Db, networkId: number) {
  const rows = await db.transaction.findMany({
    where: { networkId, status: "PENDING" },
    orderBy: { createdAt: "asc" },
    include: {
      execution: {
        select: {
          id: true,
          userId: true,
          strategyId: true,
          fundingMode: true,
          opportunity: { select: { id: true, startToken: { select: { address: true, decimals: true } } } },
        },
      },
    },
  });
  return rows.map((r) => ({
    id: r.id,
    hash: r.hash,
    from: r.from,
    to: r.to,
    nonce: r.nonce,
    gasLimit: fromDbAmount(r.gasLimit),
    createdAt: r.createdAt,
    execution: r.execution,
  }));
}
export type PendingTransaction = Awaited<ReturnType<typeof listPendingTransactions>>[number];

export interface RealizedProfitInput {
  amountIn: bigint;
  amountOut: bigint;
  gasCostNative: bigint;
  gasCostUsd: string | null;
  flashLoanFee: bigint;
  netProfit: bigint;
  netProfitUsd: string | null;
  priceSource: string;
}

/** Final state of a tx and its execution (+ the REALIZED profit record when confirmed), atomically. */
export async function settleTransaction(
  db: Db,
  s: {
    transactionId: string;
    executionId: string;
    status: Exclude<TxStatus, "PENDING">;
    gasUsed?: bigint | undefined;
    effectiveGasPrice?: bigint | undefined;
    l1Fee?: bigint | undefined;
    blockNumber?: bigint | undefined;
    errorReason?: string | undefined;
    profit?: RealizedProfitInput | undefined;
  },
): Promise<void> {
  const execStatus: ExecutionStatus =
    s.status === "CONFIRMED" ? "CONFIRMED" : s.status === "REVERTED" ? "REVERTED" : "DROPPED";
  await db.$transaction(async (t) => {
    const moved = await t.transaction.updateMany({
      where: { id: s.transactionId, status: "PENDING" },
      data: {
        status: s.status,
        ...(s.gasUsed === undefined ? {} : { gasUsed: toDbAmount(s.gasUsed) }),
        ...(s.effectiveGasPrice === undefined ? {} : { effectiveGasPrice: toDbAmount(s.effectiveGasPrice) }),
        ...(s.l1Fee === undefined ? {} : { l1Fee: toDbAmount(s.l1Fee) }),
        ...(s.blockNumber === undefined ? {} : { blockNumber: s.blockNumber }),
      },
    });
    if (moved.count !== 1) return; // already settled (another tracker run): idempotent
    await t.tradeExecution.update({
      where: { id: s.executionId },
      data: { status: execStatus, ...(s.errorReason ? { errorReason: s.errorReason.slice(0, 500) } : {}) },
    });
    if (s.status === "CONFIRMED" && s.profit) {
      const p = s.profit;
      await t.profitRecord.create({
        data: {
          executionId: s.executionId,
          resultKind: "REALIZED",
          amountIn: toDbAmount(p.amountIn),
          amountOut: toDbAmount(p.amountOut),
          gasCostNative: toDbAmount(p.gasCostNative),
          gasCostUsd: p.gasCostUsd === null ? null : toDbUsd(p.gasCostUsd),
          flashLoanFee: toDbAmount(p.flashLoanFee),
          netProfit: toDbAmount(p.netProfit),
          netProfitUsd: p.netProfitUsd === null ? null : toDbUsd(p.netProfitUsd),
          priceSource: p.priceSource,
        },
      });
    }
  });
}

/**
 * Actual spend since `since` (seeds the Redis risk counters when they are missing, e.g. after a Redis restart):
 * gas in wei for one strategy, and gas in USD for one user (from realized records).
 */
export async function actualSpendSince(db: Db, q: { strategyId: string; userId: string; since: Date }) {
  const txs = await db.transaction.findMany({
    where: {
      createdAt: { gte: q.since },
      status: { in: ["CONFIRMED", "REVERTED"] },
      execution: { strategyId: q.strategyId },
    },
    select: { gasUsed: true, effectiveGasPrice: true, l1Fee: true },
  });
  let gasWei = 0n;
  for (const t of txs) {
    gasWei +=
      (fromDbAmountOrNull(t.gasUsed) ?? 0n) * (fromDbAmountOrNull(t.effectiveGasPrice) ?? 0n) +
      (fromDbAmountOrNull(t.l1Fee) ?? 0n);
  }
  const usd = await db.profitRecord.aggregate({
    where: { recordedAt: { gte: q.since }, execution: { userId: q.userId } },
    _sum: { gasCostUsd: true },
  });
  // oxlint-disable-next-line no-underscore-dangle -- Prisma aggregate API field
  return { gasWei, gasUsd: usd._sum.gasCostUsd?.toFixed() ?? "0" }; // float-ok: exact decimal.js string
}

/** System status change (circuit breaker, D11). */
export async function setStrategyStatusById(db: Db, strategyId: string, status: "ACTIVE" | "PAUSED" | "STOPPED") {
  await db.tradingStrategy.update({ where: { id: strategyId }, data: { status } });
}
