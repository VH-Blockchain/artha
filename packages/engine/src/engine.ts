import type { Address } from "viem";
import type { PoolState, PriceMap } from "@arb/dex-adapters";
import type { EngineConfig } from "./config";
import { type Candidate, CycleIndex, type Cycle, findCycles, type OpportunityKind } from "./cycles";
import { cheapestFlash, type FlashProvider, type FundingMode } from "./flash";
import { selectPools, TokenGraph } from "./graph";
import { sizeRoute } from "./optimize";
import { calculateProfit, nativeToStartRatio, type ProfitBreakdown, type Ratio } from "./profit";
import { rankOpportunities } from "./rank";
import { type RiskScore, scoreRisk, type TokenRisk } from "./risk";
import { type AdapterLookup, type SimulatedRoute, simulateRoute } from "./simulate";

/**
 * Per-block pipeline (D4, ADR-012): pool filter → graph (incremental) → stage-1 candidates →
 * stage-2 exact simulation + sizing → profit breakdown → risk → rank. Pure: the caller supplies
 * pool states, prices, gas and flash-loan fees, and persists the result.
 */
export interface EngineSetup {
  chainId: number;
  adapters: AdapterLookup;
  config: EngineConfig;
  /** Cycle start tokens in priority order (WETH, USDC, USDT, DAI…). */
  baseTokens: readonly Address[];
  allowedTokens: ReadonlySet<string>;
  wrappedNative: Address;
  /** decimals + risk facts per lowercase token address. */
  tokens: ReadonlyMap<string, { decimals: number; risk: TokenRisk }>;
}

export interface GasContext {
  baseFeePerGas: bigint;
  priorityFeePerGas: bigint;
  /** L1 data fee for a representative executeArb tx (0 on L1). */
  l1DataFeeWei: bigint;
}

export interface BlockInput {
  blockNumber: bigint;
  /** Current state of every active pool. */
  states: readonly PoolState[];
  /** Lowercase addresses whose state changed since the last call; undefined = everything. */
  changed?: ReadonlySet<string>;
  prices: PriceMap;
  gas: GasContext;
  flashProviders: readonly FlashProvider[];
  now: Date;
  poolAgeBlocks?: ReadonlyMap<string, bigint>;
}

export interface EngineOpportunity {
  routeKey: string;
  kind: OpportunityKind;
  chainId: number;
  startToken: Address;
  cycle: Cycle;
  sim: SimulatedRoute;
  funding: FundingMode;
  breakdown: ProfitBreakdown;
  /** Same trade funded from the user's own balance (no flash fee, no flash overhead). */
  userFunded: ProfitBreakdown;
  netProfitUsd: bigint;
  gasCostUsd: bigint;
  priceImpactBps: number;
  risk: RiskScore;
  riskScore: number;
  /** In-range liquidity of the thinnest pool of the route, USD 1e18 (display). */
  minLiquidityUsd: bigint;
  hops: number;
  sizing: "closed-form" | "ternary";
  blockNumber: bigint;
}

export interface BlockStats {
  pools: number;
  cycles: number;
  rebuilt: boolean;
  truncated: boolean;
  candidates: number;
  simulated: number;
  profitable: number;
  searchMs: number;
  totalMs: number;
}

const USD = 10n ** 18n;

/** USD (1e18) → raw token units. */
function usdToUnits(usd: bigint, priceUsd: bigint, decimals: number): bigint {
  return (usd * 10n ** BigInt(decimals)) / priceUsd;
}

export class ArbEngine {
  private graph: TokenGraph | null = null;
  private index: CycleIndex | null = null;
  private poolSet = "";
  private builtAt = 0;

  constructor(private readonly setup: EngineSetup) {}

  get cycleCount(): number {
    return this.index?.cycles.length ?? 0;
  }

  evaluate(input: BlockInput): { opportunities: EngineOpportunity[]; stats: BlockStats } {
    const t0 = performance.now();
    const { config, adapters } = this.setup;
    const stateMap = new Map(input.states.map((s) => [s.pool.address.toLowerCase(), s]));
    const liquidity = new Map<string, bigint>();
    const liqOf = (s: PoolState): bigint => {
      const k = s.pool.address.toLowerCase();
      let v = liquidity.get(k);
      if (v === undefined) {
        v = adapters.forPool(s.pool).liquidityUsd(s, input.prices);
        liquidity.set(k, v);
      }
      return v;
    };

    const selected = selectPools(input.states, {
      allowedTokens: this.setup.allowedTokens,
      liquidityUsd: liqOf,
      minLiquidityUsd: config.minLiquidityUsd,
      maxPoolsPerPair: config.maxPoolsPerPair,
    });
    const key = selected
      .map((s) => s.pool.address.toLowerCase())
      .toSorted()
      .join(",");
    let rebuilt = false;
    const now = input.now.getTime();
    const current = this.graph;
    const grew = current !== null && selected.some((s) => !current.hasPool(s.pool.address));
    const interval = grew ? config.minGrowthRebuildIntervalMs : config.minRebuildIntervalMs;
    if (!this.graph || (key !== this.poolSet && now - this.builtAt >= interval)) {
      this.graph = new TokenGraph(selected);
      this.index = new CycleIndex(this.graph, this.setup.baseTokens, config.maxDepth, config.maxCachedCycles);
      this.poolSet = key;
      this.builtAt = now;
      rebuilt = true;
    } else {
      // Every pool in the graph that has a state is re-weighted (it may have left the selection).
      const inGraph = input.states.filter((s) => this.graph!.hasPool(s.pool.address));
      this.graph.update(
        input.changed ? inGraph.filter((s) => input.changed!.has(s.pool.address.toLowerCase())) : inGraph,
      );
    }

    const changed = rebuilt ? undefined : input.changed;
    const candidates: Candidate[] = this.index!.truncated
      ? findCycles(this.graph, {
          baseTokens: this.setup.baseTokens,
          maxDepth: config.maxDepth,
          thresholdBps: config.candidateThresholdBps,
          limit: config.maxCandidatesPerBlock,
        })
      : this.index!.candidates({
          changed,
          thresholdBps: config.candidateThresholdBps,
          limit: config.maxCandidatesPerBlock,
        });
    const searchMs = performance.now() - t0;

    const out: EngineOpportunity[] = [];
    let simulated = 0;
    for (const c of candidates) {
      const opp = this.evaluateCandidate(c.cycle, input, stateMap, liqOf);
      simulated++;
      if (opp) out.push(opp);
    }
    const ranked = rankOpportunities(out);
    return {
      opportunities: ranked,
      stats: {
        pools: selected.length,
        cycles: this.index!.cycles.length,
        rebuilt,
        truncated: this.index!.truncated,
        candidates: candidates.length,
        simulated,
        profitable: ranked.length,
        searchMs,
        totalMs: performance.now() - t0,
      },
    };
  }

  private evaluateCandidate(
    cycle: Cycle,
    input: BlockInput,
    states: ReadonlyMap<string, PoolState>,
    liqOf: (s: PoolState) => bigint,
  ): EngineOpportunity | null {
    const { config, adapters, tokens, wrappedNative } = this.setup;
    const start = cycle.startToken.toLowerCase();
    const startInfo = tokens.get(start);
    const startUsd = input.prices.get(start);
    const nativeUsd = input.prices.get(wrappedNative.toLowerCase());
    if (!startInfo || !startUsd || !nativeUsd) return null;
    const dec = startInfo.decimals;

    const sized = sizeRoute(cycle, states, adapters, {
      min: usdToUnits(config.minTradeUsd, startUsd, dec),
      max: usdToUnits(config.maxTradeUsd, startUsd, dec),
    });
    if (!sized || sized.grossProfit <= 0n) return null;
    let sim: SimulatedRoute;
    try {
      sim = simulateRoute(cycle, sized.sim.amountIn, states, adapters, true);
    } catch {
      return null;
    }

    const rate: Ratio | null = nativeToStartRatio(nativeUsd, startUsd, dec);
    if (!rate) return null;
    const gasPrice = input.gas.baseFeePerGas + input.gas.priorityFeePerGas;
    const gasInStart = (gas: bigint) => {
      const p = gas * gasPrice * rate.num;
      return p === 0n ? 0n : (p - 1n) / rate.den + 1n;
    };
    const minNetProfit = usdToUnits(config.minNetProfitUsd, startUsd, dec);
    const base = {
      initialCapital: sim.amountIn,
      finalOutput: sim.amountOut,
      hops: sim.hops.map((h) => ({ feeAmount: h.feeAmount, expectedOut: h.amountOut, gas: h.gas })),
      executorOverheadGas: config.executorOverheadGas,
      baseFeePerGas: input.gas.baseFeePerGas,
      priorityFeePerGas: input.gas.priorityFeePerGas,
      l1DataFeeWei: input.gas.l1DataFeeWei,
      nativeToStart: rate,
      otherCosts: 0n,
      minNetProfit,
      safetyFactorBps: config.safetyFactorBps,
      maxSlippageBps: config.maxSlippageBps,
      blockNumber: input.blockNumber,
      estimatedAt: input.now,
    };
    const userFunded = calculateProfit({ ...base, flashLoanFee: 0n, flashLoanOverheadGas: 0n });
    const flash = cheapestFlash(input.flashProviders, sim.amountIn, gasInStart);
    const breakdown = flash
      ? calculateProfit({ ...base, flashLoanFee: flash.fee, flashLoanOverheadGas: flash.overheadGas })
      : userFunded;
    if (breakdown.netProfit <= 0n || breakdown.netProfit < minNetProfit) return null;

    const poolLiquidityUsd = sim.hops.map((h) => {
      const s = states.get(h.pool.address.toLowerCase());
      return s ? liqOf(s) : 0n;
    });
    const risk = scoreRisk({
      hops: sim.hops,
      poolLiquidityUsd,
      tokens: new Map([...tokens].map(([k, v]) => [k, v.risk])),
      currentBlock: input.blockNumber,
      ...(input.poolAgeBlocks
        ? { poolAgeBlocks: sim.hops.map((h) => input.poolAgeBlocks!.get(h.pool.address.toLowerCase())) }
        : {}),
    });
    const toUsd = (amount: bigint) => (amount * startUsd) / 10n ** BigInt(dec);
    return {
      routeKey: cycle.key,
      kind: cycle.kind,
      chainId: this.setup.chainId,
      startToken: cycle.startToken,
      cycle,
      sim,
      funding: flash ? flash.mode : "USER",
      breakdown,
      userFunded,
      netProfitUsd: toUsd(breakdown.netProfit),
      gasCostUsd: (breakdown.gasCostNative * nativeUsd) / USD,
      priceImpactBps: sim.hops.reduce((s, h) => s + h.priceImpactBps, 0),
      risk,
      riskScore: risk.score,
      minLiquidityUsd: poolLiquidityUsd.reduce((m, v) => (v < m ? v : m), poolLiquidityUsd[0] ?? 0n),
      hops: sim.hops.length,
      sizing: sized.method,
      blockNumber: input.blockNumber,
    };
  }
}
