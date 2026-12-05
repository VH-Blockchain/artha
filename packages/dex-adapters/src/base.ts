import { type Abi, type Address, getAddress, type PublicClient } from "viem";
import { multicall, type MulticallCall, type MulticallResult } from "@arb/chain";
import { ERC20_ABI } from "./abis";
import { AdapterError } from "./types";

export interface KnownToken {
  address: Address;
  decimals: number;
}

export interface BaseAdapterOptions {
  chainId: number;
  key: string;
  multicall3: Address;
  /** Reads at "latest" plus explicit blocks; normally RpcPool.client(). */
  client: PublicClient;
  /** Registry tokens: their decimals are trusted (verified on-chain by registry:verify). */
  knownTokens?: readonly KnownToken[];
  /** Calls per aggregate3. */
  chunkSize?: number;
  /** ArbExecutor adapter slot of this DEX (registry `adapterId`). Needed only to encode swaps. */
  adapterId?: number;
}

/** Canonical Uniswap ordering: token0 < token1 as 160-bit numbers. */
export function sortTokens(a: Address, b: Address): [Address, Address] {
  return BigInt(a) < BigInt(b) ? [getAddress(a), getAddress(b)] : [getAddress(b), getAddress(a)];
}

/** Every unordered pair of distinct tokens. */
export function tokenPairs(tokens: readonly Address[]): Array<[Address, Address]> {
  const uniq = [...new Map(tokens.map((t) => [t.toLowerCase(), getAddress(t)])).values()];
  const out: Array<[Address, Address]> = [];
  for (let i = 0; i < uniq.length; i++)
    for (let j = i + 1; j < uniq.length; j++) out.push(sortTokens(uniq[i]!, uniq[j]!));
  return out;
}

export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

export abstract class BaseAdapter {
  readonly chainId: number;
  readonly key: string;
  readonly adapterId: number | undefined;
  protected readonly client: PublicClient;
  protected readonly multicall3: Address;
  private readonly chunkSize: number;
  private readonly decimals = new Map<string, number>();

  constructor(o: BaseAdapterOptions) {
    this.chainId = o.chainId;
    this.key = o.key;
    this.adapterId = o.adapterId;
    this.client = o.client;
    this.multicall3 = o.multicall3;
    this.chunkSize = o.chunkSize ?? 150;
    for (const t of o.knownTokens ?? []) this.decimals.set(t.address.toLowerCase(), t.decimals);
  }

  /** The executor adapter slot; encoding a swap without one is a configuration error. */
  protected requireAdapterId(): number {
    if (this.adapterId === undefined)
      throw new AdapterError(`${this.key}: no adapterId configured (registry dexes[].adapterId)`);
    return this.adapterId;
  }

  protected mc(calls: MulticallCall[], blockNumber?: bigint): Promise<MulticallResult[]> {
    return multicall(this.client, calls, {
      multicall3: this.multicall3,
      chunkSize: this.chunkSize,
      ...(blockNumber === undefined ? {} : { blockNumber }),
    });
  }

  protected call(target: Address, abi: Abi, functionName: string, args: readonly unknown[] = []): MulticallCall {
    return { target, abi, functionName, args };
  }

  /** Decimals for tokens, reading unknown ones on-chain (and caching). */
  protected async decimalsOf(tokens: readonly Address[]): Promise<Map<string, number>> {
    const unknown = [...new Set(tokens.map((t) => t.toLowerCase()))].filter((t) => !this.decimals.has(t));
    if (unknown.length) {
      const res = await this.mc(unknown.map((t) => this.call(getAddress(t), ERC20_ABI, "decimals")));
      res.forEach((r, i) => {
        if (r.ok && typeof r.result === "number") this.decimals.set(unknown[i]!, r.result);
      });
    }
    const out = new Map<string, number>();
    for (const t of tokens) {
      const d = this.decimals.get(t.toLowerCase());
      if (d === undefined) throw new AdapterError(`${this.key}: cannot read decimals() of ${t}`);
      out.set(t.toLowerCase(), d);
    }
    return out;
  }
}
