import type { Address, Hex } from "viem";
import type { V3PoolState } from "@arb/amm-math";
import type { DexType } from "@arb/shared";

/**
 * Adapter contract (P2.5). The engine depends on these types and IDexAdapter only, never on a
 * concrete DEX. Amounts are raw token units as bigint; USD is fixed-point 1e18 (display/risk only).
 */

/** Static facts about a pool, discovered once and validated (P2.11). */
export interface PoolMeta {
  chainId: number;
  dexKey: string;
  type: DexType;
  /** Checksummed. */
  address: Address;
  token0: Address;
  token1: Address;
  decimals0: number;
  decimals1: number;
  /** V2: constant-product fee. V3: feePips / 100 rounded up (display/filtering only). */
  feeBps: number;
  /** V3 only: hundredths of a bip (500 = 0.05%). */
  feePips?: number;
  /** V3 only. */
  tickSpacing?: number;
}

/** Live state at one block (P2.2: every pool in a cycle is read at the same block). */
export type PoolState =
  | { kind: "V2"; pool: PoolMeta; blockNumber: bigint; reserve0: bigint; reserve1: bigint }
  | { kind: "V3"; pool: PoolMeta; blockNumber: bigint; v3: V3PoolState };

export interface QuoteResult {
  amountIn: bigint;
  amountOut: bigint;
  /** Execution vs mid price, fee excluded, in bps (rounded up: conservative). */
  priceImpactBps: number;
  /** V3: initialized ticks crossed (gas grows with them). */
  ticksCrossed: number;
}

/** USD per 1 whole token, fixed-point 1e18, keyed by lowercase token address. */
export type PriceMap = ReadonlyMap<string, bigint>;

/** One hop of a route as the executor contract will run it (P4). */
export interface RouteHop {
  pool: PoolMeta;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  minAmountOut: bigint;
}

/** A ratio, never a float (golden rule 1): price = num / den in raw units of quote per base. */
export interface Ratio {
  num: bigint;
  den: bigint;
}

export interface IDexAdapter {
  readonly key: string;
  readonly type: DexType;
  readonly chainId: number;
  /** Find pools between the given (allowlisted) tokens. */
  discoverPools(opts: { tokens: Address[]; fromBlock?: bigint }): Promise<PoolMeta[]>;
  /** Exact state of each pool at `blockNumber` (one multicall batch per adapter). */
  fetchState(pools: PoolMeta[], blockNumber: bigint): Promise<PoolState[]>;
  /** Pure, exact, no RPC. Throws (e.g. InsufficientTickData) rather than return a doubtful number. */
  quote(state: PoolState, tokenIn: Address, amountIn: bigint): QuoteResult;
  /** On-chain cross-check (QuoterV2 / router) at a block. */
  quoteOnChain?(pool: PoolMeta, tokenIn: Address, amountIn: bigint, blockNumber: bigint): Promise<bigint>;
  /** Mid price of `base` in the other token. Display only: never decides profitability (golden rule 2). */
  spotPrice(state: PoolState, base: Address): Ratio;
  feeBps(pool: PoolMeta): number;
  /** Total value locked in USD 1e18, from token balances in range. Missing price → 0 (fails min-liquidity filters). */
  liquidityUsd(state: PoolState, prices: PriceMap): bigint;
  /** Calldata for the ArbExecutor adapter of this DEX (P4). */
  encodeSwap(hop: RouteHop): { adapterId: number; data: Hex };
  /** Gas units this hop adds to the executor transaction. */
  estimateHopGas(pool: PoolMeta, ticksCrossed?: number): bigint;
}

export class AdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdapterError";
  }
}
