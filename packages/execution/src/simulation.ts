import { type Address, getAddress, parseAbi } from "viem";
import type { Redis } from "ioredis";
import type { Db } from "@arb/db";
import { fromDbAmount, getOpportunityForSimulation, listActivePools } from "@arb/db";
import { arbExecutorAbi } from "@arb/contracts-sdk";
import {
  deserializePoolState,
  derivePrices,
  type PoolMeta,
  type PoolState,
  poolStateKey,
  stableTokens,
} from "@arb/dex-adapters";
import {
  breakdownJson,
  calculateProfit,
  type Cycle,
  encodeExecuteArb,
  type FlashProvider,
  flashFee,
  fundingModeOf,
  kindOf,
  nativeToStartRatio,
  type ProfitBreakdown,
  SimulationService,
  simulateRoute,
} from "@arb/engine";
import { fromUnits, type FundingMode, type SimulationResult, toUnits } from "@arb/shared";
import { conflict, forbidden, notFound, unavailable } from "./errors";
import type { ChainAccess, ChainResolver } from "./chains";

/**
 * POST /opportunities/:id/simulate (P5.6) and the manual execute path (P5.7). Never trusts the stored
 * numbers: pools are re-read at the latest block and the route is re-simulated exactly; with an executor
 * the real executeArb calldata is eth_called from the user's own wallet (SIMULATED).
 */
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const EXECUTOR_OVERHEAD_GAS = 85_000n; // engine default, fork-calibrated (P4.12)
const GAS_HEADROOM_BPS = 12_000n; // 1.2× estimateGas for the signed tx

export interface SimulateInput {
  opportunityId: string;
  /** Who sends the tx (eth_call `from`): the user's wallet (manual) or the platform operator (automated). */
  userAddress: Address;
  /** The executor must be owned by this address (default: userAddress). Automated: the user's wallet. */
  expectedOwner?: Address | undefined;
  fundingMode: FundingMode;
  amountIn?: bigint | undefined;
  maxSlippageBps: number;
  executorAddress?: Address | undefined;
  /** Strategy floor in USD (manual: 0). */
  minNetProfitUsd?: string | undefined;
  /**
   * Who signs, which sets the deadline (P7.4): "operator" = the platform signs at once (2 blocks);
   * "wallet" (default) = a person confirms in a wallet first (2 blocks + MANUAL_SIGNING_WINDOW_S).
   */
  signer?: "operator" | "wallet" | undefined;
}

/** Seconds a person gets to confirm in their wallet before the trade can no longer be mined (P7.4). */
export const MANUAL_SIGNING_WINDOW_S = 60n;

/**
 * P7.4 deadline from chain time (the head block's timestamp, not this machine's clock): two blocks for the
 * operator, two blocks plus the signing window for a wallet. At least 1 s per block (timestamps are seconds).
 */
export function deadlineFor(headTimestamp: bigint, blockTimeMs: number, signer: "operator" | "wallet"): bigint {
  const twoBlocks = BigInt(Math.max(1, Math.ceil((2 * blockTimeMs) / 1000))); // float-ok: block time → whole seconds
  return headTimestamp + twoBlocks + (signer === "wallet" ? MANUAL_SIGNING_WINDOW_S : 0n);
}

export interface SimulationDeps {
  db: Db;
  redis: Redis;
  chains: ChainResolver;
}

export interface SimulationOutcome {
  result: SimulationResult;
  /** Raw values for the execute path. */
  amountOut: bigint;
  netProfit: bigint;
  chainId: number;
  amountIn: bigint;
  /** USD per native token (1e18), on-chain prices. */
  nativeUsd: bigint;
  l1DataFeeWei: bigint;
  fee: { baseFeePerGas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint };
  gasEstimate: bigint | null;
  tokens: string[];
  dexes: string[];
}

function poolMetaOf(
  chainId: number,
  p: NonNullable<Awaited<ReturnType<typeof getOpportunityForSimulation>>>["routes"][number]["pool"],
): PoolMeta {
  return {
    chainId,
    dexKey: p.dex.key,
    type: p.dex.type,
    address: getAddress(p.address),
    token0: getAddress(p.token0.address),
    token1: getAddress(p.token1.address),
    decimals0: p.token0.decimals,
    decimals1: p.token1.decimals,
    feeBps: p.feeBps,
    ...(p.feePips === null ? {} : { feePips: p.feePips }),
    ...(p.tickSpacing === null ? {} : { tickSpacing: p.tickSpacing }),
  };
}

/** USD prices from the route's fresh states plus every cached pool state of the chain (on-chain sources only). */
export async function pricesFor(deps: SimulationDeps, chain: ChainAccess, fresh: PoolState[]) {
  const states = [...fresh];
  if (deps.redis.status === "ready") {
    const pools = await listActivePools(deps.db, chain.chainId);
    const keys = pools.map((p) => poolStateKey(chain.chainId, p.address));
    for (let i = 0; i < keys.length; i += 500) {
      // oxlint-disable-next-line no-await-in-loop -- bounded MGET chunks
      for (const v of await deps.redis.mget(...keys.slice(i, i + 500))) {
        if (!v) continue;
        try {
          states.push(deserializePoolState(v));
        } catch {
          // stale format: skip
        }
      }
    }
  }
  return derivePrices(states, stableTokens(chain.net));
}

/**
 * On-chain USD prices around one opportunity at `block`: the route's own pools (fresh) plus every cached pool
 * state (tracker: prices the realized gas cost even when the cache is cold).
 */
export async function opportunityPrices(
  deps: SimulationDeps,
  chain: ChainAccess,
  opportunityId: string,
  block: bigint,
) {
  const opp = await getOpportunityForSimulation(deps.db, opportunityId);
  const fresh: PoolState[] = [];
  if (opp) {
    const metas = opp.routes.map((r) => poolMetaOf(opp.networkId, r.pool));
    for (const a of chain.adapters.list(opp.networkId)) {
      const mine = metas.filter((m) => m.dexKey === a.key);
      // oxlint-disable-next-line no-await-in-loop -- one multicall batch per DEX
      if (mine.length) fresh.push(...(await a.fetchState(mine, block).catch(() => [])));
    }
  }
  return pricesFor(deps, chain, fresh);
}

export async function simulateOpportunity(deps: SimulationDeps, i: SimulateInput): Promise<SimulationOutcome> {
  const opp = await getOpportunityForSimulation(deps.db, i.opportunityId);
  if (!opp) throw notFound("opportunity");
  if (opp.isDemo)
    throw conflict("DEMO_NOT_EXECUTABLE", "demo opportunities are illustrations and cannot be simulated or executed");
  const chain = deps.chains(opp.networkId);
  if (!chain) throw unavailable("CHAIN_UNAVAILABLE", `no RPC configured for chain ${opp.networkId}`);
  if (!opp.routes.length) throw conflict("INVALID_ROUTE", "opportunity has no route");

  // 1. Fresh state of every hop's pool at one pinned block.
  const metas = opp.routes.map((r) => poolMetaOf(opp.networkId, r.pool));
  const block = await chain.pin();
  const states: PoolState[] = [];
  for (const a of chain.adapters.list(opp.networkId)) {
    const mine = metas.filter((m) => m.dexKey === a.key);
    // oxlint-disable-next-line no-await-in-loop -- one multicall batch per DEX
    if (mine.length) states.push(...(await a.fetchState(mine, block)));
  }
  if (states.length !== new Set(metas.map((m) => m.address)).size) {
    throw unavailable("STATE_UNAVAILABLE", "could not read every pool of the route at the latest block");
  }
  const stateMap = new Map(states.map((s) => [s.pool.address.toLowerCase(), s]));

  // 2. Exact re-simulation of the stored route.
  const startToken = getAddress(opp.startToken.address);
  const cycle: Cycle = {
    key: opp.routeKey ?? opp.id,
    startToken,
    kind: kindOf(opp.routes.length),
    edges: opp.routes.map((r, k) => ({
      pool: metas[k]!,
      from: r.tokenIn.address,
      to: r.tokenOut.address,
      tokenIn: getAddress(r.tokenIn.address),
      tokenOut: getAddress(r.tokenOut.address),
      weight: 0,
    })),
  };
  const amountIn = i.amountIn ?? fromDbAmount(opp.amountIn);
  let sim;
  try {
    sim = simulateRoute(cycle, amountIn, stateMap, chain.adapters, true);
  } catch (e) {
    throw conflict("ROUTE_NOT_EXECUTABLE", e instanceof Error ? e.message : "route can't be simulated");
  }

  // 3. Prices (USD, display) and gas in start-token units.
  const prices = await pricesFor(deps, chain, states);
  const wrapped = chain.net.wrappedNative;
  const startUsd = prices.get(startToken.toLowerCase());
  const nativeUsd = wrapped ? prices.get(wrapped.toLowerCase()) : undefined;
  const rate = nativeUsd && startUsd ? nativeToStartRatio(nativeUsd, startUsd, opp.startToken.decimals) : null;
  if (!rate || !startUsd || !nativeUsd)
    throw unavailable("PRICE_UNAVAILABLE", "no on-chain price for the start token or the native token");
  const fee = await chain.feeQuote();

  // Hops as the executor will run them.
  const keep = 10_000n - BigInt(i.maxSlippageBps);
  const hops = sim.hops.map((h) => {
    const enc = chain.adapters.forPool(h.pool).encodeSwap({
      pool: h.pool,
      tokenIn: h.tokenIn,
      tokenOut: h.tokenOut,
      amountIn: h.amountIn,
      minAmountOut: (h.amountOut * keep) / 10_000n,
    });
    return {
      adapterId: enc.adapterId,
      tokenIn: h.tokenIn,
      tokenOut: h.tokenOut,
      minAmountOut: (h.amountOut * keep) / 10_000n,
      data: enc.data,
    };
  });
  const sampleData = encodeExecuteArb({
    startToken,
    hops,
    amountIn,
    minProfit: 0n,
    deadline: 2n ** 40n,
    mode: i.fundingMode,
  });
  const l1DataFeeWei =
    chain.net.gas.l1DataFee === "none" ? 0n : await chain.l1DataFee(i.executorAddress ?? startToken, sampleData);
  // USD floor → start-token units, exactly: (usd × 1e18) × 10^dec / (USD per token × 1e18).
  const minNetProfit = i.minNetProfitUsd
    ? (toUnits(i.minNetProfitUsd, 18) * 10n ** BigInt(opp.startToken.decimals)) / startUsd
    : 0n;

  const profitFor = (flashFeeAmount: bigint, overhead: bigint): ProfitBreakdown =>
    calculateProfit({
      initialCapital: sim.amountIn,
      finalOutput: sim.amountOut,
      hops: sim.hops.map((h) => ({ feeAmount: h.feeAmount, expectedOut: h.amountOut, gas: h.gas })),
      executorOverheadGas: EXECUTOR_OVERHEAD_GAS,
      flashLoanOverheadGas: overhead,
      baseFeePerGas: fee.baseFeePerGas,
      priorityFeePerGas: fee.maxPriorityFeePerGas,
      l1DataFeeWei,
      nativeToStart: rate,
      flashLoanFee: flashFeeAmount,
      otherCosts: 0n,
      minNetProfit,
      safetyFactorBps: 5_000n,
      maxSlippageBps: BigInt(i.maxSlippageBps),
      blockNumber: block,
      estimatedAt: new Date(),
    });

  // 4. Funding options (docs/ux/capital-modes.md §7): honest availability with reason codes.
  const providers = await chain.flashProviders();
  const providerFor = (mode: FundingMode): FlashProvider | undefined =>
    providers.find((p) => fundingModeOf(p) === mode);
  const executor = i.executorAddress ? getAddress(i.executorAddress) : undefined;
  if (executor) {
    const owner = await chain.client
      .readContract({ address: executor, abi: arbExecutorAbi, functionName: "owner" })
      .catch(() => null);
    if (typeof owner !== "string" || getAddress(owner) !== getAddress(i.expectedOwner ?? i.userAddress)) {
      throw forbidden("executorAddress is not an ArbExecutor owned by your wallet on this chain");
    }
  }
  const balanceOf = async (who: Address) =>
    chain.client
      .readContract({ address: startToken, abi: ERC20, functionName: "balanceOf", args: [who] })
      .then((v) => (typeof v === "bigint" ? v : 0n));

  const options: SimulationResult["fundingOptions"] = [];
  for (const mode of ["USER", "INTERNAL", "FLASH_BALANCER", "FLASH_AAVE"] as const) {
    const flash = mode === "FLASH_BALANCER" || mode === "FLASH_AAVE";
    const provider = flash ? providerFor(mode) : undefined;
    if (flash && !provider) {
      options.push({ mode, available: false, reason: "PROVIDER_NOT_ON_NETWORK" });
      continue;
    }
    const feeAmount = provider ? flashFee(provider, sim.amountIn) : 0n;
    const overhead = provider?.overheadGas ?? 0n;
    const b = profitFor(feeAmount, overhead);
    const base = {
      mode,
      netProfit: b.netProfit.toString(),
      ...(provider
        ? { fee: feeAmount.toString(), feeSource: "onchain" as const, gasOverhead: overhead.toString() }
        : {}),
    };
    if (!executor) {
      options.push({ ...base, available: false, reason: "NO_EXECUTOR" });
      continue;
    }
    if (mode === "USER") {
      // oxlint-disable-next-line no-await-in-loop -- four options at most
      const bal = await balanceOf(getAddress(i.userAddress));
      if (bal < sim.amountIn) {
        options.push({ ...base, available: false, reason: "INSUFFICIENT_BALANCE" });
        continue;
      }
    }
    if (mode === "INTERNAL") {
      // oxlint-disable-next-line no-await-in-loop -- four options at most
      const bal = await balanceOf(executor);
      if (bal < sim.amountIn) {
        options.push({ ...base, available: false, reason: "INSUFFICIENT_EXECUTOR_BALANCE" });
        continue;
      }
    }
    if (b.netProfit <= 0n || b.netProfit < minNetProfit) {
      options.push({ ...base, available: false, reason: "UNPROFITABLE_WITH_FEES" });
      continue;
    }
    options.push({ ...base, available: true });
  }

  // 5. The selected mode: breakdown, then eth_call + tx request when an executor exists.
  const chosenProvider = providerFor(i.fundingMode);
  const chosenFee = chosenProvider ? flashFee(chosenProvider, sim.amountIn) : 0n;
  const breakdown = profitFor(chosenFee, chosenProvider?.overheadGas ?? 0n);
  const minProfit = breakdown.minProfit > 0n ? breakdown.minProfit : 0n;
  let onchain: SimulationResult["onchain"];
  let txRequest: SimulationResult["txRequest"] = null;
  let resultKind: "ESTIMATED" | "SIMULATED" = "ESTIMATED";
  let amountOut = sim.amountOut;
  let gasEstimate: bigint | null = null;
  let deadline: bigint | null = null;
  if (executor) {
    const head = await chain.client.getBlock({ blockTag: "latest" });
    deadline = deadlineFor(head.timestamp, chain.net.blockTimeMs, i.signer ?? "wallet");
    const request = {
      executor,
      from: getAddress(i.userAddress),
      startToken,
      hops,
      amountIn: sim.amountIn,
      minProfit,
      deadline,
      mode: i.fundingMode,
    };
    const r = await new SimulationService(chain.client).simulate(request);
    if (r.ok) {
      resultKind = "SIMULATED";
      gasEstimate = r.gasEstimate;
      amountOut = r.amountOut;
      onchain = { ok: true, amountOut: r.amountOut.toString(), profit: r.profit.toString() };
      txRequest = {
        chainId: opp.networkId,
        from: request.from,
        to: executor,
        data: encodeExecuteArb(request),
        value: "0",
        gas: ((r.gasEstimate * GAS_HEADROOM_BPS) / 10_000n).toString(),
        maxFeePerGas: fee.maxFeePerGas.toString(),
        maxPriorityFeePerGas: fee.maxPriorityFeePerGas.toString(),
      };
    } else {
      onchain = { ok: false, revert: r.revert };
    }
  }

  const netProfitUsd = startUsd
    ? fromUnits((breakdown.netProfit * startUsd) / 10n ** BigInt(opp.startToken.decimals), 18)
    : null;
  return {
    chainId: opp.networkId,
    amountOut,
    netProfit: breakdown.netProfit,
    amountIn: sim.amountIn,
    nativeUsd,
    l1DataFeeWei,
    fee: {
      baseFeePerGas: fee.baseFeePerGas,
      maxFeePerGas: fee.maxFeePerGas,
      maxPriorityFeePerGas: fee.maxPriorityFeePerGas,
    },
    gasEstimate,
    tokens: [...new Set(sim.hops.flatMap((h) => [h.tokenIn.toLowerCase(), h.tokenOut.toLowerCase()]))],
    dexes: [...new Set(sim.hops.map((h) => h.pool.dexKey))],
    result: {
      opportunityId: opp.id,
      resultKind,
      blockNumber: block.toString(),
      amountIn: sim.amountIn.toString(),
      expectedOut: sim.amountOut.toString(),
      netProfit: breakdown.netProfit.toString(),
      netProfitUsd,
      minProfit: minProfit.toString(),
      breakdown: { ...breakdownJson(breakdown), fundingMode: i.fundingMode },
      route: sim.hops.map((h, k) => ({
        hopIndex: k,
        pool: h.pool.address,
        amountIn: h.amountIn.toString(),
        expectedOut: h.amountOut.toString(),
        minOut: ((h.amountOut * keep) / 10_000n).toString(),
      })),
      ...(onchain ? { onchain } : {}),
      ...(deadline === null ? {} : { deadline: deadline.toString() }),
      fundingOptions: options,
      txRequest,
    },
  };
}
