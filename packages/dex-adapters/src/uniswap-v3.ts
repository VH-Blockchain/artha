import { type Address, encodeAbiParameters, getAddress, isAddressEqual } from "viem";
import type { V3PoolState } from "@arb/amm-math";
import { V3_FACTORY_ABI, V3_POOL_ABI, V3_QUOTER_V2_ABI } from "./abis";
import { BaseAdapter, type BaseAdapterOptions, tokenPairs, ZERO_ADDRESS } from "./base";
import { HOP_GAS } from "./encoding";
import { liquidityUsdOf, quoteState, spotPriceOf } from "./quote";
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

export interface UniswapV3AdapterOptions extends BaseAdapterOptions {
  factory: Address;
  quoter: Address;
  router?: Address;
  /** Fee tiers in pips (100, 500, 3000, 10000). */
  feeTiers: readonly number[];
  /**
   * Bitmap words fetched each side of the current word. One word spans 256·tickSpacing ticks
   * (≈ ±29% price at spacing 1, far more at wider spacings); quotes that walk past the window throw
   * InsufficientTickData instead of guessing.
   */
  wordWindow?: number;
}

/** Ceil(pips / 100): conservative bps for display and filters. */
export function pipsToBps(pips: number): number {
  return Math.ceil(pips / 100); // float-ok: small integer fee tier, not money
}

/** floor(tick / spacing), like Solidity's compress step with negative rounding. */
export function compressTick(tick: number, spacing: number): number {
  return Math.floor(tick / spacing); // float-ok: int24 tick arithmetic, exact in a double
}

/** Uniswap V3 (P2.10): discovery over fee tiers, state = slot0 + liquidity + nearby ticks. */
export class UniswapV3Adapter extends BaseAdapter implements IDexAdapter {
  readonly type = "UNISWAP_V3" as const;
  readonly factory: Address;
  readonly quoter: Address;
  readonly router: Address | undefined;
  private readonly feeTiers: readonly number[];
  private readonly wordWindow: number;

  constructor(o: UniswapV3AdapterOptions) {
    super(o);
    this.factory = getAddress(o.factory);
    this.quoter = getAddress(o.quoter);
    this.router = o.router ? getAddress(o.router) : undefined;
    this.feeTiers = o.feeTiers;
    this.wordWindow = o.wordWindow ?? 2;
  }

  async discoverPools(opts: { tokens: Address[] }): Promise<PoolMeta[]> {
    const keys = tokenPairs(opts.tokens).flatMap(([a, b]) => this.feeTiers.map((fee) => ({ a, b, fee })));
    const res = await this.mc(keys.map((k) => this.call(this.factory, V3_FACTORY_ABI, "getPool", [k.a, k.b, k.fee])));
    const found: Array<{ address: Address; token0: Address; token1: Address; fee: number }> = [];
    res.forEach((r, i) => {
      if (r.ok && typeof r.result === "string" && r.result !== ZERO_ADDRESS) {
        const k = keys[i]!;
        found.push({ address: getAddress(r.result), token0: k.a, token1: k.b, fee: k.fee });
      }
    });
    if (!found.length) return [];
    const spacings = await this.mc(found.map((p) => this.call(p.address, V3_POOL_ABI, "tickSpacing")));
    const dec = await this.decimalsOf(found.flatMap((p) => [p.token0, p.token1]));
    const out: PoolMeta[] = [];
    found.forEach((p, i) => {
      const s = spacings[i]!;
      if (!s.ok || typeof s.result !== "number") return;
      out.push({
        chainId: this.chainId,
        dexKey: this.key,
        type: this.type,
        address: p.address,
        token0: p.token0,
        token1: p.token1,
        decimals0: dec.get(p.token0.toLowerCase())!,
        decimals1: dec.get(p.token1.toLowerCase())!,
        feeBps: pipsToBps(p.fee),
        feePips: p.fee,
        tickSpacing: s.result,
      });
    });
    return out;
  }

  /**
   * Three multicall rounds, all pinned to `blockNumber`: (1) slot0 + liquidity, (2) bitmap words
   * around the current tick, (3) liquidityNet of each initialized tick in those words.
   */
  async fetchState(pools: PoolMeta[], blockNumber: bigint): Promise<PoolState[]> {
    for (const p of pools) {
      if (p.feePips === undefined || p.tickSpacing === undefined) {
        throw new AdapterError(`${this.key}: pool ${p.address} lacks feePips/tickSpacing`);
      }
    }
    const head = await this.mc(
      pools.flatMap((p) => [
        this.call(p.address, V3_POOL_ABI, "slot0"),
        this.call(p.address, V3_POOL_ABI, "liquidity"),
      ]),
      blockNumber,
    );

    interface HeadState {
      pool: PoolMeta;
      sqrtPriceX96: bigint;
      tick: number;
      liquidity: bigint;
      words: number[];
    }
    const parts: HeadState[] = [];
    pools.forEach((pool, i) => {
      const s0 = head[2 * i]!;
      const liq = head[2 * i + 1]!;
      if (!s0.ok || !liq.ok || !Array.isArray(s0.result) || typeof liq.result !== "bigint") return;
      const row: readonly unknown[] = s0.result;
      const [sqrtPriceX96, tick] = row;
      if (typeof sqrtPriceX96 !== "bigint" || typeof tick !== "number" || sqrtPriceX96 === 0n) return; // not initialized
      const center = compressTick(tick, pool.tickSpacing!) >> 8;
      const words: number[] = [];
      for (let w = center - this.wordWindow; w <= center + this.wordWindow; w++) words.push(w);
      parts.push({ pool, sqrtPriceX96, tick, liquidity: liq.result, words });
    });

    const wordCalls = parts.flatMap((p) =>
      p.words.map((w) => this.call(p.pool.address, V3_POOL_ABI, "tickBitmap", [w])),
    );
    const wordRes = await this.mc(wordCalls, blockNumber);

    const bitmaps: Array<Map<number, bigint>> = [];
    const tickCalls: Array<{ part: number; tick: number }> = [];
    let k = 0;
    const failed = new Set<number>();
    parts.forEach((p, pi) => {
      const bm = new Map<number, bigint>();
      for (const w of p.words) {
        const r = wordRes[k++]!;
        if (!r.ok || typeof r.result !== "bigint") {
          failed.add(pi);
          continue;
        }
        if (r.result === 0n) continue;
        bm.set(w, r.result);
        for (let bit = 0; bit < 256; bit++) {
          if ((r.result >> BigInt(bit)) & 1n) tickCalls.push({ part: pi, tick: (w * 256 + bit) * p.pool.tickSpacing! });
        }
      }
      bitmaps.push(bm);
    });

    const tickRes = await this.mc(
      tickCalls.map((t) => this.call(parts[t.part]!.pool.address, V3_POOL_ABI, "ticks", [t.tick])),
      blockNumber,
    );
    const nets = parts.map(() => new Map<number, bigint>());
    tickRes.forEach((r, i) => {
      const t = tickCalls[i]!;
      const row: readonly unknown[] = r.ok && Array.isArray(r.result) ? r.result : [];
      const net = row[1];
      if (typeof net !== "bigint") {
        failed.add(t.part);
        return;
      }
      nets[t.part]!.set(t.tick, net);
    });

    const out: PoolState[] = [];
    parts.forEach((p, pi) => {
      if (failed.has(pi)) return;
      const v3: V3PoolState = {
        sqrtPriceX96: p.sqrtPriceX96,
        tick: p.tick,
        liquidity: p.liquidity,
        feePips: p.pool.feePips!,
        tickSpacing: p.pool.tickSpacing!,
        tickBitmap: bitmaps[pi]!,
        wordRange: { min: p.words[0]!, max: p.words[p.words.length - 1]! },
        liquidityNet: nets[pi]!,
      };
      out.push({ kind: "V3", pool: p.pool, blockNumber, v3 });
    });
    return out;
  }

  quote(state: PoolState, tokenIn: Address, amountIn: bigint): QuoteResult {
    if (state.kind !== "V3") throw new AdapterError(`${this.key}: expected V3 state`);
    return quoteState(state, tokenIn, amountIn);
  }

  /** QuoterV2.quoteExactInputSingle at `blockNumber` (eth_call; the quoter reverts internally). */
  async quoteOnChain(pool: PoolMeta, tokenIn: Address, amountIn: bigint, blockNumber: bigint): Promise<bigint> {
    const tokenOut = isAddressEqual(tokenIn, pool.token0) ? pool.token1 : pool.token0;
    const [amountOut] = await this.client.readContract({
      address: this.quoter,
      abi: V3_QUOTER_V2_ABI,
      functionName: "quoteExactInputSingle",
      args: [{ tokenIn, tokenOut, amountIn, fee: pool.feePips!, sqrtPriceLimitX96: 0n }],
      blockNumber,
    });
    return amountOut;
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
      data: encodeAbiParameters([{ type: "uint24" }], [hop.pool.feePips ?? 0]),
    };
  }

  estimateHopGas(_pool: PoolMeta, ticksCrossed = 0): bigint {
    return HOP_GAS.UNISWAP_V3_BASE + HOP_GAS.UNISWAP_V3_PER_TICK * BigInt(ticksCrossed);
  }
}
