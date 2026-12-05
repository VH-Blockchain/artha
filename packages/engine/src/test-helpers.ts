/* Test fixtures shared by the engine unit tests and the benchmark (not exported from index.ts). */
import { type Address, getAddress } from "viem";
import {
  type IDexAdapter,
  liquidityUsdOf,
  type PoolMeta,
  type PoolState,
  quoteState,
  spotPriceOf,
  sortTokens,
} from "@arb/dex-adapters";
import type { AdapterLookup } from "./simulate";

export const E18 = 10n ** 18n;
export const token = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);

let poolSeq = 0x1000;
/** V2 pool between a and b with reserves given per token (any order). */
export function v2Pool(
  a: Address,
  b: Address,
  reserveA: bigint,
  reserveB: bigint,
  opts: { decimals?: Record<string, number>; feeBps?: number; dexKey?: string; blockNumber?: bigint } = {},
): PoolState {
  const [t0, t1] = sortTokens(a, b);
  const aIs0 = t0 === getAddress(a);
  const dec = (t: Address) => opts.decimals?.[t.toLowerCase()] ?? 18;
  const pool: PoolMeta = {
    chainId: 1,
    dexKey: opts.dexKey ?? "uniswap-v2",
    type: "UNISWAP_V2",
    address: token(poolSeq++),
    token0: t0,
    token1: t1,
    decimals0: dec(t0),
    decimals1: dec(t1),
    feeBps: opts.feeBps ?? 30,
  };
  return {
    kind: "V2",
    pool,
    blockNumber: opts.blockNumber ?? 100n,
    reserve0: aIs0 ? reserveA : reserveB,
    reserve1: aIs0 ? reserveB : reserveA,
  };
}

export const v2Adapter: IDexAdapter = {
  key: "uniswap-v2",
  type: "UNISWAP_V2",
  chainId: 1,
  discoverPools: async () => [],
  fetchState: async () => [],
  quote: quoteState,
  spotPrice: spotPriceOf,
  feeBps: (p) => p.feeBps,
  liquidityUsd: liquidityUsdOf,
  encodeSwap: () => ({ adapterId: 1, data: "0x" }),
  estimateHopGas: () => 90_000n,
};

export const lookup: AdapterLookup = { forPool: () => v2Adapter };
