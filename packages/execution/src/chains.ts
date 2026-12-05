import { createPublicClient, type Hex, http, type PublicClient } from "viem";
import { type NetworkConfig, networks, privateRelayUrlFor, rpcUrlsFor } from "@arb/config";
import { createRpcPool, estimateL1DataFee, type FeeQuote, getFeeQuote } from "@arb/chain";
import { type AdapterRegistry, createAdaptersForNetwork } from "@arb/dex-adapters";
import { type FlashProvider, readFlashProviders } from "@arb/engine";

/**
 * Per-chain RPC access for the API (simulation P5.6, tx lookups P5.7). A chain is available when its
 * registry entry is verified and RPC_URLS_<chainId> is set: the same rule as the workers.
 */
export interface ChainAccess {
  chainId: number;
  net: NetworkConfig;
  adapters: AdapterRegistry;
  client: PublicClient;
  pin(): Promise<bigint>;
  feeQuote(): Promise<FeeQuote>;
  l1DataFee(to: `0x${string}`, data: Hex): Promise<bigint>;
  flashProviders(): Promise<FlashProvider[]>;
  /** Private relay (ADR-013, PRIVATE_RELAY_URL_<chainId>, e.g. Flashbots Protect); public mempool when absent. */
  relay?: Pick<PublicClient, "sendRawTransaction"> | undefined;
  /** Blocks after inclusion before a receipt counts as final for PnL (P5.16). */
  confirmations: number;
}

/** L1: 2 blocks (≈ 24 s); L2s and local chains: 1 (their sequencer confirms; reorgs are not a practical concern). */
export function confirmationsFor(net: NetworkConfig): number {
  return net.gas.l1DataFee === "none" && !net.isLocal ? 2 : 1;
}

export type ChainResolver = (chainId: number) => ChainAccess | null;

export function chainResolverFromEnv(source: NodeJS.ProcessEnv = process.env): ChainResolver {
  const cache = new Map<number, ChainAccess | null>();
  return (chainId) => {
    if (cache.has(chainId)) return cache.get(chainId)!;
    const net = networks.get(chainId);
    let access: ChainAccess | null = null;
    if (net?.verified && net.dexes.length && rpcUrlsFor(chainId, source).length) {
      const rpc = createRpcPool(chainId, source);
      const client = rpc.client();
      let flash: { at: number; value: FlashProvider[] } | null = null;
      const relayUrl = privateRelayUrlFor(chainId, source);
      access = {
        chainId,
        net,
        adapters: createAdaptersForNetwork(net, client),
        client,
        pin: async () => (await rpc.pin()).blockNumber,
        feeQuote: () => getFeeQuote(client),
        l1DataFee: (to, data) =>
          estimateL1DataFee(client, {
            model: net.gas.l1DataFee,
            ...(net.gas.l1FeeOracle ? { oracle: net.gas.l1FeeOracle } : {}),
            chainId,
            to,
            data,
          }),
        relay: relayUrl ? createPublicClient({ transport: http(relayUrl) }) : undefined,
        confirmations: confirmationsFor(net),
        flashProviders: async () => {
          if (flash && Date.now() - flash.at < 3_600_000) return flash.value;
          flash = { at: Date.now(), value: await readFlashProviders(net, client) };
          return flash.value;
        },
      };
    }
    cache.set(chainId, access);
    return access;
  };
}
