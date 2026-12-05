import { getAddress, type Hex, toHex } from "viem";
import { type NetworkConfig, networks, rpcUrlsFor } from "@arb/config";
import { createRpcPool, type RpcPool, RpcPoolError } from "@arb/chain";
import {
  type ActivePool,
  insertPoolSnapshots,
  listActivePools,
  tokenSafetyIndex,
  updateTokenRiskFlags,
  upsertPools,
  type Db,
} from "@arb/db";
import {
  type AdapterRegistry,
  allowlistedTokens,
  checkFactoryAuthenticity,
  createAdaptersForNetwork,
  factoryRefs,
  type IDexAdapter,
  type PoolMeta,
  poolStateKey,
  poolUpdatesChannel,
  serializePoolState,
  stableTokens,
  STATE_CHANGE_TOPICS,
  TokenSafetyService,
} from "@arb/dex-adapters";
import type { Redis } from "ioredis";
import { type PoolIndexerDeps } from "./jobs/pool-indexer";
import { type ActivePoolRef, type PriceMonitorDeps } from "./jobs/price-monitor";

/**
 * Per-chain wiring of the 2E jobs: which chains run, and the real I/O behind the injected deps.
 * A chain runs when its registry entry is verified and RPC_URLS_<chainId> is set (no extra flag).
 */
export interface ChainContext {
  net: NetworkConfig;
  rpc: RpcPool;
  adapters: IDexAdapter[];
  registry: AdapterRegistry;
}

export function enabledChains(source: NodeJS.ProcessEnv = process.env): ChainContext[] {
  const out: ChainContext[] = [];
  for (const net of networks.values()) {
    if (!net.verified || !net.dexes.length || rpcUrlsFor(net.chainId, source).length === 0) continue;
    const rpc = createRpcPool(net.chainId, source);
    const registry = createAdaptersForNetwork(net, rpc.client());
    out.push({ net, rpc, adapters: registry.list(net.chainId), registry });
  }
  return out;
}

export const MIN_LIQUIDITY_USD = 50_000n * 10n ** 18n;
const STATE_TTL_SECONDS = 600;
/** Lowest address-list cap seen among public providers (publicnode). */
const LOG_ADDRESS_CHUNK = 10;

/** Redis keys owned by the jobs (cursor = last block scanned for PairCreated; last = price-monitor). */
export const indexerCursorKey = (chainId: number) => `indexer:cursor:${chainId}`;
export const monitorLastKey = (chainId: number) => `monitor:last:${chainId}`;

async function getBig(redis: Redis, key: string): Promise<bigint | null> {
  const v = await redis.get(key);
  return v && /^\d+$/.test(v) ? BigInt(v) : null;
}

export function poolIndexerDeps(ctx: ChainContext, db: Db, redis: Redis): PoolIndexerDeps {
  const { net, rpc, adapters } = ctx;
  const safety = new TokenSafetyService(rpc.client());
  return {
    chainId: net.chainId,
    adapters,
    allowlist: allowlistedTokens(net),
    stables: stableTokens(net),
    minLiquidityUsd: MIN_LIQUIDITY_USD,
    safetyMaxAgeMs: 7 * 24 * 3600 * 1000,
    maxSafetyChecksPerRun: 25,
    // ≈ 1 hour of blocks: enough for the 10-minute schedule, bounded after downtime.
    maxLogScanBlocks: BigInt(Math.ceil(3_600_000 / net.blockTimeMs)), // float-ok: block count
    now: Date.now,
    pinBlock: async () => (await rpc.pin(2n)).blockNumber,
    getCursor: () => getBig(redis, indexerCursorKey(net.chainId)),
    setCursor: async (b) => {
      await redis.set(indexerCursorKey(net.chainId), b.toString());
    },
    checkAuthenticity: (pools, block) =>
      checkFactoryAuthenticity(rpc.client(), net.multicall3!, pools, factoryRefs(net), block),
    checkToken: (token, holder, block) => safety.check(token, holder, block),
    loadTokens: () => tokenSafetyIndex(db, net.chainId),
    upsertPools: (pools) => upsertPools(db, net.chainId, pools),
    saveRiskFlags: (token, flags) => updateTokenRiskFlags(db, net.chainId, token, { ...flags }),
  };
}

export function toPoolMeta(chainId: number, p: ActivePool): PoolMeta {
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

/** Full refresh + snapshot about once a minute, whatever the chain's block time. */
export function fullRefreshEvery(net: NetworkConfig): bigint {
  return BigInt(Math.max(1, Math.ceil(60_000 / net.blockTimeMs))); // float-ok: block count from block time
}

export function priceMonitorDeps(ctx: ChainContext, db: Db, redis: Redis): PriceMonitorDeps {
  const { net, rpc, adapters } = ctx;
  const chainId = net.chainId;
  let cache: { at: number; pools: ActivePoolRef[] } | null = null;
  const topics: Hex[] = Object.values(STATE_CHANGE_TOPICS);
  let addressFiltered = false;
  let poolSet: string | null = null;
  return {
    chainId,
    poolSetKey: {
      get: () => poolSet,
      set: (k) => {
        poolSet = k;
      },
    },
    adapters,
    stables: stableTokens(net),
    maxGapBlocks: fullRefreshEvery(net) * 5n,
    fullRefreshEveryBlocks: fullRefreshEvery(net),
    // The pool set changes only when pool-indexer runs: reload it at most every 30 s.
    loadPools: async () => {
      if (cache && Date.now() - cache.at < 30_000) return cache.pools;
      const rows = await listActivePools(db, chainId);
      const pools = rows.map((r) => ({ id: r.id, meta: toPoolMeta(chainId, r) }));
      // An empty set is not cached: right after boot the first index is still running.
      cache = pools.length ? { at: Date.now(), pools } : null;
      return pools;
    },
    pinBlock: async () => (await rpc.pin()).blockNumber,
    getLastBlock: () => getBig(redis, monitorLastKey(chainId)),
    setLastBlock: async (b) => {
      await redis.set(monitorLastKey(chainId), b.toString());
    },
    // Topic-only query filtered locally is cheapest (one call). Some providers refuse it (publicnode:
    // "specify an address") and others cap address lists (publicnode: 10), so on refusal this
    // chain switches for good to address-filtered chunks of LOG_ADDRESS_CHUNK.
    changedPools: async (pools, from, to) => {
      const watched = new Set(pools.map((p) => p.toLowerCase()));
      const changed = new Set<string>();
      const collect = (logs: unknown) => {
        if (!Array.isArray(logs)) return;
        for (const l of logs) {
          if (typeof l !== "object" || l === null || !("address" in l) || typeof l.address !== "string") continue;
          const a = l.address.toLowerCase();
          if (watched.has(a)) changed.add(a);
        }
      };
      const range = { topics: [topics], fromBlock: toHex(from), toBlock: toHex(to) };
      if (!addressFiltered) {
        try {
          collect(await rpc.request({ method: "eth_getLogs", params: [range] }, { minBlock: to }));
          return changed;
        } catch (e) {
          // Only a provider's answer means "topic-only queries refused". An outage (every attempt failed:
          // RpcPoolError) is not a refusal: fail this run and retry the cheap query next block (P7.6).
          if (e instanceof RpcPoolError) throw e;
          addressFiltered = true;
        }
      }
      for (let i = 0; i < pools.length; i += LOG_ADDRESS_CHUNK) {
        const params = [{ ...range, address: pools.slice(i, i + LOG_ADDRESS_CHUNK) }];
        // oxlint-disable-next-line no-await-in-loop -- providers rate-limit bursts; chunks are few
        const logs = await rpc.request({ method: "eth_getLogs", params }, { minBlock: to });
        collect(logs);
      }
      return changed;
    },
    writeStates: async (states) => {
      const tx = redis.multi();
      for (const s of states)
        tx.set(poolStateKey(chainId, s.pool.address), serializePoolState(s), "EX", STATE_TTL_SECONDS);
      await tx.exec();
    },
    publish: async (blockNumber, pools) => {
      await redis.publish(poolUpdatesChannel(chainId), JSON.stringify({ blockNumber: blockNumber.toString(), pools }));
    },
    insertSnapshots: (rows) => insertPoolSnapshots(db, rows),
  };
}
