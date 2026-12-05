import type { Address } from "viem";
import { describe, expect, it, vi } from "vitest";
import {
  type IDexAdapter,
  liquidityUsdOf,
  type PoolMeta,
  type PoolState,
  quoteState,
  spotPriceOf,
  type TokenRiskFlags,
} from "@arb/dex-adapters";
import { type PoolIndexerDeps, runPoolIndexer } from "./pool-indexer";
import { type ActivePoolRef, type PriceMonitorDeps, runPriceMonitor } from "./price-monitor";

const WETH: Address = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const ODD: Address = "0x1111111111111111111111111111111111111111";
const E18 = 10n ** 18n;

const meta = (address: Address, token0: Address, token1: Address, d0 = 6): PoolMeta => ({
  chainId: 1,
  dexKey: "uniswap-v2",
  type: "UNISWAP_V2",
  address,
  token0,
  token1,
  decimals0: d0,
  decimals1: 18,
  feeBps: 30,
});
const DEEP = meta("0x00000000000000000000000000000000000000A1", USDC, WETH); // $60M
const SHALLOW = meta("0x00000000000000000000000000000000000000A2", USDC, WETH); // $2k
const STRANGER = meta("0x00000000000000000000000000000000000000A3", ODD, WETH, 18); // $60M of WETH side
const FAKE = meta("0x00000000000000000000000000000000000000A4", USDC, WETH);

const reserves: Record<string, [bigint, bigint]> = {
  [DEEP.address]: [30_000_000n * 10n ** 6n, 10_000n * E18],
  [SHALLOW.address]: [1_000n * 10n ** 6n, E18 / 3n],
  [STRANGER.address]: [1_000_000n * E18, 10_000n * E18],
  [FAKE.address]: [30_000_000n * 10n ** 6n, 10_000n * E18],
};

function adapter(pools: PoolMeta[], fetched: string[] = []): IDexAdapter {
  return {
    key: "uniswap-v2",
    type: "UNISWAP_V2",
    chainId: 1,
    discoverPools: vi.fn(async () => pools),
    fetchState: vi.fn(async (ps: PoolMeta[], blockNumber: bigint) => {
      fetched.push(...ps.map((p) => p.address));
      return ps.map((pool): PoolState => {
        const [reserve0, reserve1] = reserves[pool.address]!;
        return { kind: "V2", pool, blockNumber, reserve0, reserve1 };
      });
    }),
    quote: quoteState,
    spotPrice: spotPriceOf,
    feeBps: (p) => p.feeBps,
    liquidityUsd: liquidityUsdOf,
    encodeSwap: () => ({ adapterId: 1, data: "0x" }),
    estimateHopGas: () => 1n,
  };
}

const flags = (safe: boolean): TokenRiskFlags => ({
  checkedAt: new Date(0).toISOString(),
  blockNumber: "100",
  safe,
  decimals: 18,
  decimalsOk: true,
  transferOk: true,
  feeOnTransfer: !safe,
  transferFeeBps: safe ? 0 : 500,
  rebasingSuspect: false,
  blacklistable: false,
  upgradeableProxy: false,
  implementation: null,
  reasons: safe ? [] : ["FEE_ON_TRANSFER"],
});

function indexerDeps(over: Partial<PoolIndexerDeps> = {}) {
  const upserts: Parameters<PoolIndexerDeps["upsertPools"]>[0][] = [];
  const saved: Array<[Address, TokenRiskFlags]> = [];
  let cursor: bigint | null = null;
  const deps: PoolIndexerDeps = {
    chainId: 1,
    adapters: [adapter([DEEP, SHALLOW, STRANGER, FAKE])],
    allowlist: [WETH, USDC],
    stables: [USDC],
    minLiquidityUsd: 50_000n * E18,
    safetyMaxAgeMs: 1_000,
    maxSafetyChecksPerRun: 10,
    maxLogScanBlocks: 1_000n,
    now: () => 0,
    pinBlock: async () => 100n,
    getCursor: async () => cursor,
    setCursor: async (b) => {
      cursor = b;
    },
    checkAuthenticity: async (pools) => new Set(pools.filter((p) => p !== FAKE).map((p) => p.address.toLowerCase())),
    checkToken: vi.fn(async () => flags(false)),
    loadTokens: async () => new Map(),
    upsertPools: async (pools) => {
      upserts.push(pools);
      return { upserted: pools.length, validated: pools.filter((p) => p.isValidated).length, newTokens: 0 };
    },
    saveRiskFlags: async (t, f) => {
      saved.push([t, f]);
    },
    ...over,
  };
  return { deps, upserts, saved, cursor: () => cursor };
}

describe("pool-indexer", () => {
  it("validates, drops fakes, safety-checks unknown tokens and stores the verdicts", async () => {
    const { deps, upserts, saved, cursor } = indexerDeps();
    const res = await runPoolIndexer(deps);
    expect(res).toMatchObject({ discovered: 4, withState: 4, validated: 1, safetyChecked: 1 });
    expect(res.rejected).toEqual({ NOT_FROM_FACTORY: 1, LOW_LIQUIDITY: 1, TOKEN_NOT_ALLOWED: 1 });
    const stored = upserts[0]!;
    expect(stored.map((p) => p.address)).toEqual([DEEP.address, SHALLOW.address, STRANGER.address]); // FAKE dropped
    expect(stored.map((p) => p.isValidated)).toEqual([true, false, false]);
    expect(stored[0]).toMatchObject({ poolType: "CONSTANT_PRODUCT", feePips: null, tickSpacing: null });
    expect(saved).toEqual([[ODD, flags(false)]]);
    expect(deps.checkToken).toHaveBeenCalledWith(ODD, STRANGER.address, 100n);
    expect(cursor()).toBe(100n);
  });

  it("accepts a token that passed safety, and reuses fresh stored results", async () => {
    const pass = indexerDeps({ checkToken: vi.fn(async () => flags(true)) });
    expect((await runPoolIndexer(pass.deps)).validated).toBe(2);

    const fresh = { ...flags(true), checkedAt: new Date(500).toISOString() };
    const cached = indexerDeps({
      now: () => 1_000,
      loadTokens: async () => new Map([[ODD.toLowerCase(), { isAllowlisted: false, riskFlags: fresh }]]),
    });
    expect(await runPoolIndexer(cached.deps)).toMatchObject({ validated: 2, safetyChecked: 0 });
    expect(cached.deps.checkToken).not.toHaveBeenCalled();
  });

  it("falls back to getPair when the log scan fails, keeping the cursor; caps the scan window", async () => {
    const discover = vi.fn(async (o: { fromBlock?: bigint }) => {
      if (o.fromBlock !== undefined) throw new Error("request limit reached");
      return [DEEP];
    });
    const a = { ...adapter([DEEP]), discoverPools: discover };
    const h = indexerDeps({ adapters: [a], getCursor: async () => 90n });
    let saved: bigint | null = null;
    h.deps.setCursor = async (b) => {
      saved = b;
    };
    expect(await runPoolIndexer(h.deps)).toMatchObject({ logScan: "failed", validated: 1 });
    expect(saved).toBeNull();

    const far = vi.fn(async () => [DEEP]);
    const b = indexerDeps({
      adapters: [{ ...adapter([DEEP]), discoverPools: far }],
      getCursor: async () => 5n,
      maxLogScanBlocks: 50n,
    });
    await runPoolIndexer(b.deps);
    expect(far).toHaveBeenCalledWith({ tokens: [WETH, USDC], fromBlock: 50n, toBlock: 100n });
  });

  it("never upserts a pool whose state could not be read (transient RPC failure)", async () => {
    const a = adapter([DEEP, SHALLOW]);
    a.fetchState = async (ps: PoolMeta[], blockNumber: bigint) =>
      ps
        .filter((p) => p !== SHALLOW)
        .map((pool): PoolState => {
          const [reserve0, reserve1] = reserves[pool.address]!;
          return { kind: "V2", pool, blockNumber, reserve0, reserve1 };
        });
    const { deps, upserts } = indexerDeps({ adapters: [a] });
    expect((await runPoolIndexer(deps)).rejected).toEqual({ NO_STATE: 1 });
    expect(upserts[0]!.map((p) => p.address)).toEqual([DEEP.address]);
  });

  it("scans logs from the cursor on later runs", async () => {
    const discover = vi.fn(async () => [DEEP]);
    const a = { ...adapter([DEEP]), discoverPools: discover };
    const { deps } = indexerDeps({ adapters: [a], getCursor: async () => 90n });
    await runPoolIndexer(deps);
    expect(discover).toHaveBeenCalledWith({ tokens: [WETH, USDC], fromBlock: 91n, toBlock: 100n });
  });
});

function monitorDeps(pools: ActivePoolRef[], over: Partial<PriceMonitorDeps> = {}) {
  const fetched: string[] = [];
  const written: PoolState[] = [];
  const published: Array<[bigint, string[]]> = [];
  const snaps: unknown[] = [];
  let last: bigint | null = null;
  let head = 100n;
  const deps: PriceMonitorDeps = {
    chainId: 1,
    adapters: [adapter([], fetched)],
    stables: [USDC],
    maxGapBlocks: 50n,
    fullRefreshEveryBlocks: 1_000n,
    loadPools: async () => pools,
    pinBlock: async () => head,
    getLastBlock: async () => last,
    setLastBlock: async (b) => {
      last = b;
    },
    changedPools: vi.fn(async () => new Set([SHALLOW.address.toLowerCase()])),
    writeStates: async (s) => {
      written.push(...s);
    },
    publish: async (b, p) => {
      published.push([b, p]);
    },
    insertSnapshots: async (rows) => {
      snaps.push(...rows);
      return rows.length;
    },
    ...over,
  };
  return { deps, fetched, written, published, snaps, setHead: (h: bigint) => (head = h) };
}

describe("price-monitor", () => {
  const pools: ActivePoolRef[] = [
    { id: "p1", meta: DEEP },
    { id: "p2", meta: SHALLOW },
  ];

  it("refreshes everything and snapshots on the first run, then only pools with events", async () => {
    const m = monitorDeps(pools);
    expect(await runPriceMonitor(m.deps)).toMatchObject({ mode: "full", refreshed: 2, snapshots: 2 });
    expect(m.snaps[0]).toMatchObject({ poolId: "p1", blockNumber: 100n, liquidityUsd: 60_000_000n * E18 });

    m.setHead(101n);
    expect(await runPriceMonitor(m.deps)).toMatchObject({ mode: "incremental", refreshed: 1, snapshots: 0 });
    expect(m.deps.changedPools).toHaveBeenCalledWith([DEEP.address, SHALLOW.address], 101n, 101n);
    expect(m.fetched).toEqual([DEEP.address, SHALLOW.address, SHALLOW.address]);
    expect(m.published.at(-1)).toEqual([101n, [SHALLOW.address.toLowerCase()]]);

    expect(await runPriceMonitor(m.deps)).toMatchObject({ mode: "skip" }); // same head
  });

  it("falls back to a full refresh after a long gap or at the sampling boundary", async () => {
    const m = monitorDeps(pools, { getLastBlock: async () => 10n });
    expect((await runPriceMonitor(m.deps)).mode).toBe("full"); // gap 90 > 50

    const b = monitorDeps(pools, { getLastBlock: async () => 999n });
    b.setHead(1_000n);
    expect((await runPriceMonitor(b.deps)).mode).toBe("full"); // crossed 1000
  });

  it("refreshes everything when the watched pool set changes, e.g. right after the first index (P7.6)", async () => {
    let current: ActivePoolRef[] = [pools[0]!];
    let key: string | null = null;
    const m = monitorDeps(pools, {
      loadPools: async () => current,
      poolSetKey: { get: () => key, set: (k) => (key = k) },
    });
    expect(await runPriceMonitor(m.deps)).toMatchObject({ mode: "full", refreshed: 1 });
    current = pools; // the indexer added a pool
    m.setHead(101n);
    expect(await runPriceMonitor(m.deps)).toMatchObject({ mode: "full", refreshed: 2 }); // not just the changed one
    m.setHead(102n);
    expect(await runPriceMonitor(m.deps)).toMatchObject({ mode: "incremental" });
  });

  it("writes nothing when no pool changed", async () => {
    const m = monitorDeps(pools, { getLastBlock: async () => 99n, changedPools: async () => new Set() });
    expect(await runPriceMonitor(m.deps)).toMatchObject({ mode: "incremental", refreshed: 0 });
    expect(m.written).toEqual([]);
    expect(m.published).toEqual([]);
  });
});
