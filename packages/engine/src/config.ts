/**
 * Engine tunables. Defaults are conservative, and the worker may override them per chain.
 * Raw-unit limits (minTrade/maxTrade) are derived per start token from USD values at run time.
 */
export interface EngineConfig {
  /** Max hops per cycle (2..4). Default 3. */
  maxDepth: number;
  /** Stage 1: only cycles whose marginal product beats 1 + threshold become candidates. */
  candidateThresholdBps: number;
  /** Max candidates sent to exact simulation per block (CPU guard, P3.6). */
  maxCandidatesPerBlock: number;
  /** Deepest N pools kept per token pair (P3.6). */
  maxPoolsPerPair: number;
  /** Pools below this in-range liquidity are left out of the graph (1e18 USD). */
  minLiquidityUsd: bigint;
  /** Structural cycles cached for incremental search; beyond this the engine searches fully each block. */
  maxCachedCycles: number;
  /** Trade-size bounds in USD (1e18), converted to start-token units with on-chain prices. */
  minTradeUsd: bigint;
  maxTradeUsd: bigint;
  /** Opportunities below this net profit (USD 1e18) are discarded. */
  minNetProfitUsd: bigint;
  /** minProfit sent to the contract = max(minNetProfit, netProfit × this / 10000). */
  safetyFactorBps: bigint;
  /** Per-hop minOut tolerance. */
  maxSlippageBps: bigint;
  /** Opportunity lifetime in blocks (P3.12). */
  maxAgeBlocks: bigint;
  /**
   * The cycle index is rebuilt when the selected pool set changes, at most this often (it takes
   * ~1 s for 2,000 pools). In between, pools that left the selection stay in the graph, and the
   * exact stage and risk checks still apply to them.
   */
  minRebuildIntervalMs: number;
  /**
   * When new pools join the selection (cold start, pool-indexer additions) the index is rebuilt after this
   * shorter guard instead of minRebuildIntervalMs: an opportunity on a new pool shouldn't wait a minute.
   */
  minGrowthRebuildIntervalMs: number;
  /**
   * Gas outside the hops: executor logic + 21k intrinsic + calldata. Calibrated on a mainnet fork (P4.12,
   * contracts/test-foundry/fork/ForkArb.t.sol asserts the model stays at or above the measurements).
   */
  executorOverheadGas: bigint;
}

export const DEFAULT_ENGINE_CONFIG: EngineConfig = {
  maxDepth: 3,
  candidateThresholdBps: 1,
  maxCandidatesPerBlock: 50,
  maxPoolsPerPair: 6,
  minLiquidityUsd: 50_000n * 10n ** 18n,
  maxCachedCycles: 250_000,
  minTradeUsd: 10n * 10n ** 18n,
  maxTradeUsd: 1_000_000n * 10n ** 18n,
  minNetProfitUsd: 1n * 10n ** 18n,
  safetyFactorBps: 5_000n,
  maxSlippageBps: 50n,
  maxAgeBlocks: 3n,
  executorOverheadGas: 85_000n,
  minRebuildIntervalMs: 60_000,
  minGrowthRebuildIntervalMs: 5_000,
};

export function engineConfig(over: Partial<EngineConfig> = {}): EngineConfig {
  const c = { ...DEFAULT_ENGINE_CONFIG, ...over };
  if (c.maxDepth < 2 || c.maxDepth > 4) throw new RangeError(`maxDepth must be 2..4, got ${c.maxDepth}`);
  return c;
}
