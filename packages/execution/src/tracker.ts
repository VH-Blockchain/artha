import { type Address, decodeEventLog, getAddress, type Hash, type Hex, isAddressEqual } from "viem";
import type { Redis } from "ioredis";
import type { Db, PendingTransaction } from "@arb/db";
import { listPendingTransactions, setStrategyStatusById, settleTransaction } from "@arb/db";
import { arbExecutorAbi } from "@arb/contracts-sdk";
import { parseRevert } from "@arb/engine";
import { fromUnits } from "@arb/shared";
import type { ChainAccess } from "./chains";
import { notify, publishEvent } from "./events";
import type { RiskManagementService } from "./risk";
import { opportunityPrices } from "./simulation";

/**
 * Tx tracker (P5.16), one run per chain on a schedule. Stateless by design (P5.17): every run reloads the
 * PENDING transactions from Postgres, so a restarted worker simply resumes.
 *  - receipt with enough confirmations → CONFIRMED (decode ArbExecuted; realized PnL from the receipt) or REVERTED
 *    (revert reason by replaying the call one block earlier; circuit breaker bookkeeping);
 *  - no receipt and the operator's nonce already consumed by another tx → DROPPED (replaced);
 *  - no receipt, unknown to the node, older than `dropAfterMs` → DROPPED (never landed / evicted).
 * Each outcome settles (or releases) the risk reservation and pushes `execution.update` to the user.
 */
export interface TrackerDeps {
  db: Db;
  redis: Redis;
  risk: RiskManagementService;
  now?: () => Date;
  dropAfterMs?: number;
}

export interface TrackerRun {
  chainId: number;
  pending: number;
  confirmed: number;
  reverted: number;
  dropped: number;
  waiting: number;
}

interface ReceiptLike {
  status: "success" | "reverted";
  blockNumber: bigint;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  logs: ReadonlyArray<{ address: Address; data: Hex; topics: readonly Hex[] }>;
  /** OP-stack receipts carry the L1 data fee (wei); Arbitrum folds it into gasUsed. */
  l1Fee?: bigint | null;
}

const DEFAULT_DROP_AFTER_MS = 10 * 60_000;

/** USD (decimal string) of a raw amount at a 1e18 price, or null when unpriced. */
const usd = (amount: bigint, decimals: number, price: bigint | undefined) =>
  price === undefined ? null : fromUnits((amount * price) / 10n ** BigInt(decimals), 18);

function decodeArbExecuted(receipt: ReceiptLike, executor: Address) {
  for (const log of receipt.logs) {
    if (!isAddressEqual(log.address, executor)) continue;
    try {
      const ev = decodeEventLog({ abi: arbExecutorAbi, data: log.data, topics: log.topics as [Hex, ...Hex[]] }); // oxlint-disable-line typescript/no-unsafe-type-assertion -- receipt log topics
      if (ev.eventName === "ArbExecuted") return ev.args;
    } catch {
      // another event
    }
  }
  return null;
}

export async function trackChain(d: TrackerDeps, chain: ChainAccess): Promise<TrackerRun> {
  const run: TrackerRun = { chainId: chain.chainId, pending: 0, confirmed: 0, reverted: 0, dropped: 0, waiting: 0 };
  const pending = await listPendingTransactions(d.db, chain.chainId);
  run.pending = pending.length;
  if (!pending.length) return run;
  const head = await chain.client.getBlockNumber();
  for (const tx of pending) {
    // oxlint-disable-next-line no-await-in-loop -- few pending txs; each needs its own receipt
    const outcome = await trackOne(d, chain, tx, head);
    run[outcome]++;
  }
  return run;
}

async function trackOne(
  d: TrackerDeps,
  chain: ChainAccess,
  tx: PendingTransaction,
  head: bigint,
): Promise<"confirmed" | "reverted" | "dropped" | "waiting"> {
  const hash = tx.hash as Hash; // oxlint-disable-line typescript/no-unsafe-type-assertion -- stored lowercase tx hash
  const userId = tx.execution.userId;
  const receipt = (await chain.client.getTransactionReceipt({ hash }).catch(() => null)) as ReceiptLike | null; // oxlint-disable-line typescript/no-unsafe-type-assertion -- viem receipt (+ optional l1Fee)

  if (!receipt) {
    const known = await chain.client.getTransaction({ hash }).catch(() => null);
    const used = await chain.client
      .getTransactionCount({ address: getAddress(tx.from), blockTag: "latest" })
      .catch(() => null);
    const age = (d.now?.() ?? new Date()).getTime() - tx.createdAt.getTime();
    const replaced = !known && used !== null && BigInt(used) > tx.nonce;
    if (!replaced && (known || age < (d.dropAfterMs ?? DEFAULT_DROP_AFTER_MS))) return "waiting";
    await settleTransaction(d.db, {
      transactionId: tx.id,
      executionId: tx.execution.id,
      status: "DROPPED",
      errorReason: replaced ? "DROPPED: nonce used by another transaction" : "DROPPED: never mined",
    });
    const resv = await d.risk.takeReservation(hash);
    if (resv) await d.risk.release(resv.res);
    await publishEvent(d.redis, `executions:${userId}`, "execution.update", {
      id: tx.execution.id,
      status: "DROPPED",
      txHash: hash,
    });
    return "dropped";
  }

  if (head - receipt.blockNumber + 1n < BigInt(chain.confirmations)) return "waiting";
  const gasCostNative = receipt.gasUsed * receipt.effectiveGasPrice + (receipt.l1Fee ?? 0n);
  const resv = await d.risk.takeReservation(hash);

  if (receipt.status === "reverted") {
    // Replay the call one block earlier for a reason (approximate: in-block ordering may differ).
    let reason = "reverted";
    const full = await chain.client.getTransaction({ hash }).catch(() => null);
    if (full) {
      try {
        await chain.client.call({
          account: full.from,
          to: full.to ?? undefined,
          data: full.input,
          blockNumber: receipt.blockNumber - 1n,
        });
        reason = "reverted (succeeds when replayed one block earlier: state changed in-block)";
      } catch (e) {
        reason = `reverted: ${JSON.stringify(parseRevert(e), (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))}`;
      }
    }
    await settleTransaction(d.db, {
      transactionId: tx.id,
      executionId: tx.execution.id,
      status: "REVERTED",
      gasUsed: receipt.gasUsed,
      effectiveGasPrice: receipt.effectiveGasPrice,
      l1Fee: receipt.l1Fee ?? undefined,
      blockNumber: receipt.blockNumber,
      errorReason: reason,
    });
    if (resv) await d.risk.settle(resv.res, gasCostNative, resv.nativeUsd);
    if (tx.execution.strategyId && (await d.risk.recordOutcome(tx.execution.strategyId, true))) {
      await setStrategyStatusById(d.db, tx.execution.strategyId, "PAUSED");
      await publishEvent(d.redis, `strategies:${userId}`, "strategy.status", {
        id: tx.execution.strategyId,
        status: "PAUSED",
        reason: "circuit_breaker",
      });
      await notify(d.db, d.redis, userId, "strategy.circuit_breaker", {
        strategyId: tx.execution.strategyId,
        lastTx: hash,
      });
    }
    await publishEvent(d.redis, `executions:${userId}`, "execution.update", {
      id: tx.execution.id,
      status: "REVERTED",
      txHash: hash,
      reason,
    });
    return "reverted";
  }

  // Confirmed: realized PnL from the ArbExecuted event and the receipt's actual gas.
  const ev = decodeArbExecuted(receipt, getAddress(tx.to));
  const start = tx.execution.opportunity.startToken;
  const prices = await opportunityPrices(
    { db: d.db, redis: d.redis, chains: () => chain },
    chain,
    tx.execution.opportunity.id,
    receipt.blockNumber,
  ).catch(() => new Map<string, bigint>());
  const wrapped = chain.net.wrappedNative;
  const nativeUsd = wrapped ? prices.get(wrapped.toLowerCase()) : undefined;
  const startUsd = prices.get(start.address.toLowerCase());
  const isNativeStart = wrapped !== null && isAddressEqual(start.address as Address, wrapped); // oxlint-disable-line typescript/no-unsafe-type-assertion -- stored address
  // Gas in start-token units: exact when the start token is the wrapped native token, else via on-chain prices.
  const gasInStart = isNativeStart
    ? gasCostNative
    : nativeUsd && startUsd
      ? (gasCostNative * nativeUsd * 10n ** BigInt(start.decimals) + startUsd * 10n ** 18n - 1n) /
        (startUsd * 10n ** 18n)
      : null;
  const profit = ev?.profit ?? 0n;
  const amountIn = ev?.amountIn ?? 0n;
  const amountOut = ev?.amountOut ?? 0n;
  const netProfit = gasInStart === null ? profit : profit - gasInStart;
  await settleTransaction(d.db, {
    transactionId: tx.id,
    executionId: tx.execution.id,
    status: "CONFIRMED",
    gasUsed: receipt.gasUsed,
    effectiveGasPrice: receipt.effectiveGasPrice,
    l1Fee: receipt.l1Fee ?? undefined,
    blockNumber: receipt.blockNumber,
    ...(ev ? {} : { errorReason: "confirmed without an ArbExecuted event" }),
    profit: {
      amountIn,
      amountOut,
      gasCostNative,
      gasCostUsd: usd(gasCostNative, 18, nativeUsd),
      flashLoanFee: amountOut > amountIn + profit ? amountOut - amountIn - profit : 0n,
      netProfit,
      netProfitUsd: usd(netProfit, start.decimals, startUsd),
      // Never overstate PnL silently: without a price, netProfit excludes gas and says so.
      priceSource:
        gasInStart === null
          ? `receipt:${hash}@${receipt.blockNumber}; UNPRICED gas (netProfit excludes gas cost)`
          : `receipt:${hash}@${receipt.blockNumber}; prices:pool-states(derivePrices)`,
    },
  });
  if (resv) await d.risk.settle(resv.res, gasCostNative, resv.nativeUsd);
  if (tx.execution.strategyId) await d.risk.recordOutcome(tx.execution.strategyId, false);
  const payload = {
    id: tx.execution.id,
    status: "CONFIRMED",
    txHash: hash,
    realized: {
      resultKind: "REALIZED",
      netProfit: netProfit.toString(),
      netProfitUsd: usd(netProfit, start.decimals, startUsd),
    },
  };
  await publishEvent(d.redis, `executions:${userId}`, "execution.update", payload);
  await notify(d.db, d.redis, userId, "execution.confirmed", payload);
  return "confirmed";
}
