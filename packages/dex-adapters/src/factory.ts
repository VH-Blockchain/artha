import type { Address, PublicClient } from "viem";
import type { NetworkConfig } from "@arb/config";
import { AdapterRegistry } from "./registry";
import { UniswapV2Adapter } from "./uniswap-v2";
import { UniswapV3Adapter } from "./uniswap-v3";
import type { FactoryRef } from "./validation";
import type { IDexAdapter } from "./types";

/** Symbols treated as $1 anchors by derivePrices (display/filters only). */
export const STABLE_SYMBOLS: ReadonlySet<string> = new Set(["USDC", "USDT", "USD₮0", "DAI", "USDC.e", "USDbC", "USDG"]);

export function stableTokens(net: NetworkConfig): Address[] {
  return net.tokens.filter((t) => STABLE_SYMBOLS.has(t.symbol)).map((t) => t.address);
}

export function allowlistedTokens(net: NetworkConfig): Address[] {
  return net.tokens.map((t) => t.address);
}

export function factoryRefs(net: NetworkConfig): FactoryRef[] {
  const out: FactoryRef[] = [];
  for (const d of net.dexes) {
    if (d.type === "UNISWAP_V2" || d.type === "UNISWAP_V3")
      out.push({ dexKey: d.key, type: d.type, factory: d.factory });
  }
  return out;
}

/**
 * One adapter per registry DEX of a verified network. DEX types without an adapter yet are
 * skipped (the registry is the source of truth; new types land with their adapter class).
 */
export function createAdaptersForNetwork(
  net: NetworkConfig,
  client: PublicClient,
  opts: { wordWindow?: number; chunkSize?: number } = {},
): AdapterRegistry {
  if (!net.multicall3) throw new Error(`network ${net.chainId} has no multicall3`);
  const base = {
    chainId: net.chainId,
    multicall3: net.multicall3,
    client,
    knownTokens: net.tokens.map((t) => ({ address: t.address, decimals: t.decimals })),
    ...(opts.chunkSize === undefined ? {} : { chunkSize: opts.chunkSize }),
  };
  const adapters: IDexAdapter[] = [];
  for (const d of net.dexes) {
    if (d.type === "UNISWAP_V2" && d.router && d.feeBps !== undefined) {
      adapters.push(
        new UniswapV2Adapter({
          ...base,
          key: d.key,
          factory: d.factory,
          router: d.router,
          feeBps: d.feeBps,
          ...(d.adapterId === undefined ? {} : { adapterId: d.adapterId }),
        }),
      );
    } else if (d.type === "UNISWAP_V3" && d.quoter && d.feeTiers?.length) {
      adapters.push(
        new UniswapV3Adapter({
          ...base,
          key: d.key,
          factory: d.factory,
          quoter: d.quoter,
          ...(d.router ? { router: d.router } : {}),
          feeTiers: d.feeTiers,
          ...(d.adapterId === undefined ? {} : { adapterId: d.adapterId }),
          ...(opts.wordWindow === undefined ? {} : { wordWindow: opts.wordWindow }),
        }),
      );
    }
  }
  const reg = new AdapterRegistry();
  for (const a of adapters) reg.register(a);
  return reg;
}
