import { type Address, encodeAbiParameters, getAddress, isAddressEqual } from "viem";
import { V2_FACTORY_ABI, V2_PAIR_ABI, V2_ROUTER_ABI } from "./abis";
import { BaseAdapter, type BaseAdapterOptions, tokenPairs, ZERO_ADDRESS } from "./base";
import { liquidityUsdOf, quoteState, spotPriceOf } from "./quote";
import { HOP_GAS } from "./encoding";
import {
  AdapterError,
  type IDexAdapter,
  type PoolMeta,
  type PoolState,
  type PriceMap,
  type QuoteResult,
  type Ratio,
  type RouteHop,
} from "./types";

const PAIR_CREATED = V2_FACTORY_ABI[1];

export interface UniswapV2AdapterOptions extends BaseAdapterOptions {
  factory: Address;
  router: Address;
  /** Constant-product fee (Uniswap/Sushi: 30). */
  feeBps: number;
}

/**
 * Uniswap V2-style DEX (P2.9). Configured per (chain, factory, router, fee), so the same class
 * serves Uniswap V2, SushiSwap V2 and later PancakeSwap V2.
 */
export class UniswapV2Adapter extends BaseAdapter implements IDexAdapter {
  readonly type = "UNISWAP_V2" as const;
  readonly factory: Address;
  readonly router: Address;
  private readonly fee: number;

  constructor(o: UniswapV2AdapterOptions) {
    super(o);
    this.factory = getAddress(o.factory);
    this.router = getAddress(o.router);
    this.fee = o.feeBps;
  }

  /**
   * factory.getPair for every pair of the given tokens (one multicall). With `fromBlock`, also
   * scans PairCreated logs from there to `toBlock` (default latest) for new pairs that contain at
   * least one of the tokens. Their other token is unknown, so validation (P2.11) then requires
   * it to pass TokenSafetyService.
   */
  async discoverPools(opts: { tokens: Address[]; fromBlock?: bigint; toBlock?: bigint }): Promise<PoolMeta[]> {
    const pairs = tokenPairs(opts.tokens);
    const res = await this.mc(pairs.map(([a, b]) => this.call(this.factory, V2_FACTORY_ABI, "getPair", [a, b])));
    const found = new Map<string, { address: Address; token0: Address; token1: Address }>();
    res.forEach((r, i) => {
      if (r.ok && typeof r.result === "string" && r.result !== ZERO_ADDRESS) {
        const [token0, token1] = pairs[i]!;
        found.set(r.result.toLowerCase(), { address: getAddress(r.result), token0, token1 });
      }
    });
    if (opts.fromBlock !== undefined) {
      for (const p of await this.pairsFromLogs(opts.tokens, opts.fromBlock, opts.toBlock)) {
        found.set(p.address.toLowerCase(), p);
      }
    }
    return this.withDecimals([...found.values()]);
  }

  /** PairCreated logs in chunks (public RPCs cap eth_getLogs ranges). */
  async pairsFromLogs(
    tokens: readonly Address[],
    fromBlock: bigint,
    toBlock?: bigint,
    chunk = 5_000n,
  ): Promise<Array<{ address: Address; token0: Address; token1: Address }>> {
    const want = new Set(tokens.map((t) => t.toLowerCase()));
    const end = toBlock ?? (await this.client.getBlockNumber());
    const out: Array<{ address: Address; token0: Address; token1: Address }> = [];
    for (let from = fromBlock; from <= end; from += chunk) {
      const to = from + chunk - 1n < end ? from + chunk - 1n : end;
      // oxlint-disable-next-line no-await-in-loop -- sequential ranges keep RPC load bounded
      const logs = await this.client.getLogs({
        address: this.factory,
        event: PAIR_CREATED,
        fromBlock: from,
        toBlock: to,
      });
      for (const l of logs) {
        const { token0, token1, pair } = l.args;
        if (!token0 || !token1 || !pair) continue;
        if (!want.has(token0.toLowerCase()) && !want.has(token1.toLowerCase())) continue;
        out.push({ address: getAddress(pair), token0: getAddress(token0), token1: getAddress(token1) });
      }
    }
    return out;
  }

  private async withDecimals(
    found: Array<{ address: Address; token0: Address; token1: Address }>,
  ): Promise<PoolMeta[]> {
    const dec = await this.decimalsOf(found.flatMap((p) => [p.token0, p.token1]));
    return found.map((p) => ({
      chainId: this.chainId,
      dexKey: this.key,
      type: this.type,
      address: p.address,
      token0: p.token0,
      token1: p.token1,
      decimals0: dec.get(p.token0.toLowerCase())!,
      decimals1: dec.get(p.token1.toLowerCase())!,
      feeBps: this.fee,
    }));
  }

  /** getReserves at one block. Pools whose call fails are left out (callers compare lengths). */
  async fetchState(pools: PoolMeta[], blockNumber: bigint): Promise<PoolState[]> {
    const res = await this.mc(
      pools.map((p) => this.call(p.address, V2_PAIR_ABI, "getReserves")),
      blockNumber,
    );
    const out: PoolState[] = [];
    res.forEach((r, i) => {
      if (!r.ok || !Array.isArray(r.result)) return;
      const row: readonly unknown[] = r.result;
      const [reserve0, reserve1] = row;
      if (typeof reserve0 !== "bigint" || typeof reserve1 !== "bigint") return;
      out.push({ kind: "V2", pool: pools[i]!, blockNumber, reserve0, reserve1 });
    });
    return out;
  }

  quote(state: PoolState, tokenIn: Address, amountIn: bigint): QuoteResult {
    if (state.kind !== "V2") throw new AdapterError(`${this.key}: expected V2 state`);
    return quoteState(state, tokenIn, amountIn);
  }

  /** The deployed router's own answer at `blockNumber` (fork tests compare it with quote()). */
  async quoteOnChain(pool: PoolMeta, tokenIn: Address, amountIn: bigint, blockNumber: bigint): Promise<bigint> {
    const tokenOut = isAddressEqual(tokenIn, pool.token0) ? pool.token1 : pool.token0;
    const amounts = await this.client.readContract({
      address: this.router,
      abi: V2_ROUTER_ABI,
      functionName: "getAmountsOut",
      args: [amountIn, [tokenIn, tokenOut]],
      blockNumber,
    });
    return amounts[1]!;
  }

  spotPrice(state: PoolState, base: Address): Ratio {
    return spotPriceOf(state, base);
  }

  feeBps(pool: PoolMeta): number {
    return pool.feeBps;
  }

  liquidityUsd(state: PoolState, prices: PriceMap): bigint {
    return liquidityUsdOf(state, prices);
  }

  encodeSwap(hop: RouteHop) {
    return {
      adapterId: this.requireAdapterId(),
      data: encodeAbiParameters([{ type: "address" }], [hop.pool.address]),
    };
  }

  estimateHopGas(): bigint {
    return HOP_GAS.UNISWAP_V2;
  }
}
