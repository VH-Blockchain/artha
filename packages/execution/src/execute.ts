import { getAddress, type Hex, parseAbi } from "viem";
import type { Redis } from "ioredis";
import type { Db } from "@arb/db";
import {
  findExecution,
  getStrategyForExecution,
  markSubmissionFailed,
  recordFailedExecution,
  recordSubmission,
} from "@arb/db";
import type { FundingMode } from "@arb/shared";
import type { ChainResolver } from "./chains";
import { ServiceError } from "./errors";
import { notify, publishEvent } from "./events";
import type { NonceManager } from "./nonce";
import type { RiskManagementService } from "./risk";
import { type OperatorSigner, txHashOf } from "./signer";
import { simulateOpportunity } from "./simulation";

/**
 * Automated execution (P5.15), one BullMQ job per (opportunity, strategy):
 *   idempotency → strategy + executor checks (operator authorized on-chain) → re-simulate at the latest block
 *   from the operator (eth_call of the real executeArb) → RiskManagementService → nonce lock → sign → record the
 *   execution + tx (PENDING) → broadcast (private relay when configured, else public) → WS + notification.
 * Every refusal is recorded as a FAILED execution with its reason, so the user sees why nothing happened and
 * a re-delivered job stops at the idempotency check.
 */
export interface ExecutionJob {
  opportunityId: string;
  strategyId: string;
  userId: string;
  fundingMode: FundingMode;
  maxSlippageBps: number;
}

/**
 * Idempotent BullMQ job id for one (opportunity, strategy) pair. BullMQ refuses a custom id that contains
 * `:` (its key separator) unless it has exactly three parts, so the two ids are joined with `_`.
 */
export const executionJobId = (opportunityId: string, strategyId: string): string =>
  `exec_${opportunityId}_${strategyId}`;

export interface ExecutionDeps {
  db: Db;
  redis: Redis;
  chains: ChainResolver;
  signer: OperatorSigner | null;
  nonces: NonceManager;
  risk: RiskManagementService;
  now?: () => Date;
  /** P7.4: refuse public-mempool submission where front-running is possible (see privateRelayRequired). */
  requirePrivateRelay?: (chainId: number) => boolean;
}

/** Chains with a public mempool, where a pending arbitrage can be seen and front-run (L2 sequencers are not). */
export const PUBLIC_MEMPOOL_CHAINS: ReadonlySet<number> = new Set([1, 56, 137, 11_155_111]);

/**
 * P7.4 default: in staging/production, automated trades on a public-mempool chain go through a private relay
 * (PRIVATE_RELAY_URL_<chainId>) or not at all, unless ALLOW_PUBLIC_MEMPOOL=true. Dev/test may use the mempool.
 */
export function privateRelayRequired(appEnv: string, allowPublicMempool: boolean) {
  const deployed = appEnv === "staging" || appEnv === "production";
  return (chainId: number) => deployed && !allowPublicMempool && PUBLIC_MEMPOOL_CHAINS.has(chainId);
}

export type ExecutionResult =
  | { status: "duplicate"; executionId: string }
  | { status: "refused"; executionId: string | null; code: string; reason: string }
  | { status: "submitted"; executionId: string; hash: Hex; via: "PRIVATE" | "PUBLIC" };

const EXECUTOR_VIEW_ABI = parseAbi([
  "function operator() view returns (address)",
  "function operatorExpiry() view returns (uint64)",
  "function paused() view returns (bool)",
]);

export async function runExecution(d: ExecutionDeps, job: ExecutionJob): Promise<ExecutionResult> {
  const existing = await findExecution(d.db, job.opportunityId, job.strategyId);
  if (existing) return { status: "duplicate", executionId: existing.id };

  const refuse = async (code: string, reason: string): Promise<ExecutionResult> => {
    const row = await recordFailedExecution(d.db, {
      userId: job.userId,
      strategyId: job.strategyId,
      opportunityId: job.opportunityId,
      fundingMode: job.fundingMode,
      errorReason: `${code}: ${reason}`,
    });
    await publishEvent(d.redis, `executions:${job.userId}`, "execution.update", {
      id: row.id,
      status: "FAILED",
      reason: code,
    });
    return { status: "refused", executionId: row.id, code, reason };
  };

  const strategy = await getStrategyForExecution(d.db, job.strategyId);
  if (!strategy || strategy.userId !== job.userId)
    return refuse("STRATEGY_NOT_FOUND", "strategy missing or not owned by the job's user");
  if (!strategy.executorAddress || !strategy.ownerAddress) return refuse("NO_EXECUTOR", "strategy has no executor");
  if (job.fundingMode === "USER")
    return refuse("MODE_NOT_ALLOWED", "automated execution can't pull from the user's wallet");
  if (!d.signer) return refuse("NO_OPERATOR_KEY", "operator signer not configured (OPERATOR_KEY_SOURCE)");
  const signer = d.signer;
  const executor = getAddress(strategy.executorAddress);

  const opp = await d.db.arbitrageOpportunity.findUnique({
    where: { id: job.opportunityId },
    select: { networkId: true, status: true, isDemo: true },
  });
  if (!opp || opp.isDemo) return refuse("OPPORTUNITY_NOT_FOUND", "opportunity missing or demo");
  if (opp.status !== "ACTIVE") return refuse("OPPORTUNITY_NOT_ACTIVE", `opportunity is ${opp.status}`);
  const chain = d.chains(opp.networkId);
  if (!chain) return refuse("CHAIN_UNAVAILABLE", `no RPC for chain ${opp.networkId}`);
  if (!chain.relay && d.requirePrivateRelay?.(opp.networkId)) {
    return refuse(
      "PRIVATE_RELAY_REQUIRED",
      `chain ${opp.networkId} has a public mempool: set PRIVATE_RELAY_URL_${opp.networkId} (or ALLOW_PUBLIC_MEMPOOL=true to accept the front-running risk)`,
    );
  }

  // On-chain authorization: the owner granted this operator rights that haven't expired (ADR-010).
  try {
    const [op, expiry, paused] = await Promise.all([
      chain.client.readContract({ address: executor, abi: EXECUTOR_VIEW_ABI, functionName: "operator" }),
      chain.client.readContract({ address: executor, abi: EXECUTOR_VIEW_ABI, functionName: "operatorExpiry" }),
      chain.client.readContract({ address: executor, abi: EXECUTOR_VIEW_ABI, functionName: "paused" }),
    ]);
    if (getAddress(op) !== signer.address)
      return refuse("OPERATOR_NOT_AUTHORIZED", "the executor's owner hasn't authorized this operator");
    const nowSec = BigInt(Math.floor((d.now?.() ?? new Date()).getTime() / 1000)); // float-ok: unix seconds
    if (expiry <= nowSec) return refuse("OPERATOR_EXPIRED", "operator authorization expired");
    if (paused) return refuse("EXECUTOR_PAUSED", "executor is paused by its owner or the guardian");
  } catch (e) {
    return refuse("EXECUTOR_UNREADABLE", e instanceof Error ? e.message.split("\n")[0]! : "executor read failed");
  }

  // Re-simulate at the latest block from the operator (executor owned by the user).
  let sim;
  try {
    sim = await simulateOpportunity(
      { db: d.db, redis: d.redis, chains: d.chains },
      {
        opportunityId: job.opportunityId,
        userAddress: signer.address,
        expectedOwner: getAddress(strategy.ownerAddress),
        fundingMode: job.fundingMode,
        maxSlippageBps: job.maxSlippageBps,
        executorAddress: executor,
        minNetProfitUsd: strategy.config.minNetProfitUsd,
        signer: "operator",
      },
    );
  } catch (e) {
    if (e instanceof ServiceError) return refuse(e.code, e.message);
    throw e; // RPC/infra failure: let BullMQ record it (no execution row, so a later job may retry)
  }
  const tx = sim.result.txRequest;
  if (sim.result.onchain?.ok !== true || !tx) {
    return refuse("SIMULATION_FAILED", JSON.stringify(sim.result.onchain?.revert ?? "no eth_call result"));
  }

  const decision = await d.risk.check({
    strategy,
    chainId: sim.chainId,
    tokens: sim.tokens,
    dexes: sim.dexes,
    amountIn: sim.amountIn,
    netProfitUsd: sim.result.netProfitUsd,
    requestedSlippageBps: job.maxSlippageBps,
    maxFeePerGas: BigInt(tx.maxFeePerGas),
    gasLimit: BigInt(tx.gas),
    l1FeeWei: sim.l1DataFeeWei,
    nativeUsd: sim.nativeUsd,
  });
  if (!decision.ok) return refuse(`RISK_${decision.code}`, decision.detail);

  const via: "PRIVATE" | "PUBLIC" = chain.relay ? "PRIVATE" : "PUBLIC";
  // Mutated inside the nonce callback (a holder object keeps TypeScript's narrowing honest).
  const st: { ids: { executionId: string; transactionId: string } | null; hash: Hex } = { ids: null, hash: "0x" };
  try {
    await d.nonces.withNonce(sim.chainId, signer.address, chain.client, async (nonce) => {
      const raw = await signer.signTransaction({
        type: "eip1559",
        chainId: sim.chainId,
        to: tx.to as Hex, // oxlint-disable-line typescript/no-unsafe-type-assertion -- validated address from the simulation
        data: tx.data as Hex, // oxlint-disable-line typescript/no-unsafe-type-assertion -- hex calldata from encodeExecuteArb
        value: 0n,
        gas: BigInt(tx.gas),
        maxFeePerGas: BigInt(tx.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas),
        nonce,
      });
      st.hash = txHashOf(raw);
      // Recorded BEFORE broadcast: a crash after this point leaves a PENDING row the tracker resolves.
      st.ids = await recordSubmission(d.db, {
        userId: job.userId,
        strategyId: job.strategyId,
        opportunityId: job.opportunityId,
        fundingMode: job.fundingMode,
        simulatedOut: sim.amountOut,
        simulatedProfit: sim.netProfit,
        tx: {
          networkId: sim.chainId,
          hash: st.hash,
          from: signer.address,
          to: executor,
          nonce: BigInt(nonce),
          gasLimit: BigInt(tx.gas),
          via,
        },
      });
      await d.risk.saveReservation(st.hash, decision.reservation, sim.nativeUsd);
      await (chain.relay ?? chain.client).sendRawTransaction({ serializedTransaction: raw });
    });
  } catch (e) {
    const reason = e instanceof Error ? e.message.split("\n")[0]! : String(e);
    await d.risk.release(decision.reservation);
    if (st.ids) {
      const { executionId, transactionId } = st.ids;
      await markSubmissionFailed(d.db, executionId, transactionId, `BROADCAST_FAILED: ${reason}`);
      await publishEvent(d.redis, `executions:${job.userId}`, "execution.update", {
        id: executionId,
        status: "FAILED",
        reason: "BROADCAST_FAILED",
      });
      return { status: "refused", executionId, code: "BROADCAST_FAILED", reason };
    }
    return refuse("SIGNING_FAILED", reason);
  }

  if (!st.ids) throw new Error("nonce callback completed without recording the submission");
  const { executionId } = st.ids;
  const hash = st.hash;
  await publishEvent(d.redis, `executions:${job.userId}`, "execution.update", {
    id: executionId,
    status: "SUBMITTED",
    txHash: hash,
    via,
  });
  await notify(d.db, d.redis, job.userId, "execution.submitted", {
    executionId,
    txHash: hash,
    strategyId: job.strategyId,
  });
  return { status: "submitted", executionId, hash, via };
}
