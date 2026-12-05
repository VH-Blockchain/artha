import type { Address } from "viem";
import { derivePrices, type IDexAdapter, type PoolMeta, type PoolState } from "@arb/dex-adapters";
import type { PoolSnapshotInput } from "@arb/db";

/**
 * price-monitor (P2.14), one run per new block per chain (polling; ADR-007 keeps WS optional):
 *  - pin the head block;
 *  - find pools that emitted Sync / Swap / Mint / Burn since the last processed block (eth_getLogs)
 *    and refetch only those, all at the pinned block;
 *  - refetch everything on the first run, after a gap longer than `maxGapBlocks`, and every
 *    `fullRefreshEveryBlocks` (which is also when a PoolSnapshot sample is written);
 *  - write each state to Redis and publish the changed list for the engine.
 */
export interface ActivePoolRef {
  id: string;
  meta: PoolMeta;
}

export interface PriceMonitorDeps {
  chainId: number;
  adapters: readonly IDexAdapter[];
  stables: readonly Address[];
  maxGapBlocks: bigint;
  fullRefreshEveryBlocks: bigint;
  loadPools: () => Promise<ActivePoolRef[]>;
  pinBlock: () => Promise<bigint>;
  getLastBlock: () => Promise<bigint | null>;
  setLastBlock: (block: bigint) => Promise<void>;
  /** Addresses (lowercase) among `pools` with a state-changing event in [from, to]. */
  changedPools: (pools: readonly Address[], from: bigint, to: bigint) => Promise<Set<string>>;
  writeStates: (states: PoolState[]) => Promise<void>;
  publish: (blockNumber: bigint, pools: string[]) => Promise<void>;
  insertSnapshots: (rows: PoolSnapshotInput[]) => Promise<number>;
  /**
   * Remembers the watched pool set between runs. A different set forces a full refresh, so pools that joined
   * (e.g. right after the first index) get a state at once instead of at the next full boundary (P7.6).
   */
  poolSetKey?: { get: () => string | null; set: (key: string) => void };
  /** Called after states were written for `blockNumber` (D4: enqueue the engine run). */
  onRefreshed?: (blockNumber: bigint) => Promise<void>;
}

export interface PriceMonitorResult {
  chainId: number;
  blockNumber: string;
  mode: "skip" | "incremental" | "full";
  watched: number;
  refreshed: number;
  failed: number;
  snapshots: number;
}

export async function runPriceMonitor(d: PriceMonitorDeps): Promise<PriceMonitorResult> {
  const head = await d.pinBlock();
  const last = await d.getLastBlock();
  const pools = await d.loadPools();
  const base = { chainId: d.chainId, blockNumber: head.toString(), watched: pools.length };
  if (last !== null && head <= last) return { ...base, mode: "skip", refreshed: 0, failed: 0, snapshots: 0 };

  const boundary = (b: bigint) => b / d.fullRefreshEveryBlocks;
  const setKey = pools
    .map((p) => p.meta.address.toLowerCase())
    .toSorted()
    .join(",");
  const setChanged = d.poolSetKey ? d.poolSetKey.get() !== setKey : false;
  const full = last === null || head - last > d.maxGapBlocks || boundary(head) !== boundary(last) || setChanged;

  let targets = pools;
  if (!full) {
    const changed = await d.changedPools(
      pools.map((p) => p.meta.address),
      last + 1n,
      head,
    );
    targets = pools.filter((p) => changed.has(p.meta.address.toLowerCase()));
  }

  const states: PoolState[] = [];
  for (const a of d.adapters) {
    const mine = targets.filter((p) => p.meta.dexKey === a.key).map((p) => p.meta);
    if (!mine.length) continue;
    // oxlint-disable-next-line no-await-in-loop -- one multicall batch per DEX at the pinned block
    states.push(...(await a.fetchState(mine, head)));
  }

  if (states.length) {
    await d.writeStates(states);
    await d.publish(
      head,
      states.map((s) => s.pool.address.toLowerCase()),
    );
    await d.onRefreshed?.(head);
  }

  let snapshots = 0;
  if (full && states.length) {
    const prices = derivePrices(states, d.stables);
    const idOf = new Map(pools.map((p) => [p.meta.address.toLowerCase(), p.id]));
    const byKey = new Map(d.adapters.map((a) => [a.key, a]));
    snapshots = await d.insertSnapshots(
      states.map((s) => {
        const liquidityUsd = byKey.get(s.pool.dexKey)?.liquidityUsd(s, prices) ?? 0n;
        const poolId = idOf.get(s.pool.address.toLowerCase())!;
        return s.kind === "V2"
          ? { poolId, blockNumber: head, reserve0: s.reserve0, reserve1: s.reserve1, liquidityUsd }
          : {
              poolId,
              blockNumber: head,
              sqrtPriceX96: s.v3.sqrtPriceX96,
              liquidity: s.v3.liquidity,
              tick: s.v3.tick,
              liquidityUsd,
            };
      }),
    );
  }

  await d.setLastBlock(head);
  d.poolSetKey?.set(setKey);
  return {
    ...base,
    mode: full ? "full" : "incremental",
    refreshed: states.length,
    failed: targets.length - states.length,
    snapshots,
  };
}
