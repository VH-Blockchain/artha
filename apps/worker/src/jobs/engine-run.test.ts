import { type Address, getAddress } from "viem";
import { describe, expect, it } from "vitest";
import {
  type IDexAdapter,
  liquidityUsdOf,
  type PoolState,
  quoteState,
  sortTokens,
  spotPriceOf,
} from "@arb/dex-adapters";
import { engineConfig } from "@arb/engine";
import type { NewOpportunity } from "@arb/db";
import { type EngineIO, type EnginePoolRef, EngineRunner, type EngineTokenRef } from "./engine-run";

const t = (n: number): Address => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const WETH = t(0xe1);
const USDC = t(0xc1);
const DAI = t(0xd1);
const E18 = 10n ** 18n;
const U6 = 10n ** 6n;
const dec: Record<string, number> = { [USDC.toLowerCase()]: 6 };

let seq = 0x5000;
function pool(a: Address, b: Address, ra: bigint, rb: bigint, block: bigint): PoolState {
  const [t0, t1] = sortTokens(a, b);
  const aIs0 = t0 === a;
  return {
    kind: "V2",
    pool: {
      chainId: 1,
      dexKey: "uniswap-v2",
      type: "UNISWAP_V2",
      address: t(seq++),
      token0: t0,
      token1: t1,
      decimals0: dec[t0.toLowerCase()] ?? 18,
      decimals1: dec[t1.toLowerCase()] ?? 18,
      feeBps: 30,
    },
    blockNumber: block,
    reserve0: aIs0 ? ra : rb,
    reserve1: aIs0 ? rb : ra,
  };
}

const adapter: IDexAdapter = {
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

function harness(initial: PoolState[]) {
  let states = initial;
  const failPersist = { n: 0 };
  const persisted: Array<NewOpportunity & { routeKey: string }> = [];
  const published: unknown[] = [];
  const expiredAt: bigint[] = [];
  const tokens = new Map<string, EngineTokenRef>(
    [WETH, USDC, DAI].map((a, i) => [
      a.toLowerCase(),
      { id: `tok-${i}`, decimals: dec[a.toLowerCase()] ?? 18, allowlisted: true, riskFlags: {} },
    ]),
  );
  const refs = (): EnginePoolRef[] =>
    states.map((s) => ({
      id: `pool-${s.pool.address}`,
      dexId: "dex-1",
      token0Id: `id-${s.pool.token0}`,
      token1Id: `id-${s.pool.token1}`,
      meta: s.pool,
    }));
  const io: EngineIO = {
    chainId: 1,
    blockTimeMs: 12_000,
    wrappedNative: WETH,
    stables: [USDC, DAI],
    adapters: { forPool: () => adapter },
    config: engineConfig({ minLiquidityUsd: 0n, minRebuildIntervalMs: 0 }),
    loadPools: async () => refs(),
    loadTokens: async () => tokens,
    readStates: async () => states,
    gas: async () => ({ baseFeePerGas: 10n ** 9n, priorityFeePerGas: 0n, l1DataFeeWei: 0n }),
    flashProviders: async () => [{ key: "balancer-v2", feeWad: 0n, overheadGas: 40_000n }],
    persist: async (o) => {
      if (failPersist.n > 0) {
        failPersist.n--;
        throw Object.assign(new Error("Can't reach database server"), { code: "P1001" });
      }
      persisted.push(o);
      return { id: `opp-${persisted.length}`, created: true };
    },
    expire: async (b) => {
      expiredAt.push(b);
      return [];
    },
    publish: async (m) => {
      published.push(m);
    },
    now: () => new Date(0),
  };
  return {
    runner: new EngineRunner(io),
    persisted,
    published,
    expiredAt,
    failPersist,
    set: (s: PoolState[]) => (states = s),
  };
}

describe("EngineRunner", () => {
  // Fair USDC/WETH and DAI/WETH; USDC/DAI planted 2% off.
  const uw = pool(USDC, WETH, 30_000_000n * U6, 10_000n * E18, 100n);
  const dw = pool(DAI, WETH, 30_000_000n * E18, 10_000n * E18, 100n);
  const ud = pool(USDC, DAI, 5_000_000n * U6, 5_100_000n * E18, 100n);

  it("persists ESTIMATED opportunities with ids, hops and a string breakdown, then publishes", async () => {
    const h = harness([uw, dw, ud]);
    const r = await h.runner.run();
    expect(r).toMatchObject({ mode: "run", blockNumber: "100", changed: 3 });
    expect(r.opportunities).toBeGreaterThan(0);
    const o = h.persisted[0]!;
    expect(o).toMatchObject({
      networkId: 1,
      resultKind: "ESTIMATED",
      isDemo: false,
      slippageBps: 50,
      blockNumber: 100n,
    });
    expect(o.netProfit).toBeGreaterThan(0n);
    expect(o.routes.length).toBe(o.type === "SIMPLE" ? 2 : 3);
    expect(o.routes[0]!.amountIn).toBe(o.amountIn);
    expect(o.routes.at(-1)!.expectedOut).toBe(o.expectedOut);
    expect(o.routes.every((x) => x.minOut < x.expectedOut)).toBe(true);
    expect(o.breakdown).toMatchObject({ funding: "FLASH_BALANCER", netProfit: o.netProfit.toString() });
    expect(o.netProfitUsd).toMatch(/^\d+(\.\d+)?$/);
    expect(h.expiredAt).toEqual([97n]); // 100 − maxAgeBlocks(3)
    const ids = h.persisted.map((_, i) => `opp-${i + 1}`);
    expect(h.published).toEqual([{ blockNumber: "100", upserted: ids, created: ids, expired: [] }]);
  });

  it("skips a block it already evaluated, and re-scores only pools that changed", async () => {
    const h = harness([uw, dw, ud]);
    await h.runner.run();
    expect((await h.runner.run()).mode).toBe("skip");
    h.set([{ ...uw, blockNumber: 101n }, dw, ud]);
    expect(await h.runner.run()).toMatchObject({ mode: "run", blockNumber: "101", changed: 1 });
  });

  it("a run that failed to persist is not forgotten: the retry re-scores the same changes (P7.6)", async () => {
    if (ud.kind !== "V2") throw new Error("fixture");
    const h = harness([uw, dw, { ...ud, reserve1: 5_000_000n * E18 }]); // fair market
    expect((await h.runner.run()).opportunities).toBe(0); // incremental mode from now on
    h.set([uw, dw, { ...ud, blockNumber: 101n }]); // the discrepancy appears on one pool
    h.failPersist.n = 1; // Postgres is down for this run
    await expect(h.runner.run()).rejects.toThrow("Can't reach database server");
    const retry = await h.runner.run(); // same block, database back
    expect(retry).toMatchObject({ mode: "run", blockNumber: "101", changed: 1 });
    expect(h.persisted.length).toBeGreaterThan(0); // detected and persisted, not lost
  });

  it("finds nothing in a fair market", async () => {
    // USDC (0xc1) is token0: reserve1 is the DAI side.
    if (ud.kind !== "V2") throw new Error("fixture");
    const h = harness([uw, dw, { ...ud, reserve1: 5_000_000n * E18 }]);
    expect((await h.runner.run()).opportunities).toBe(0);
    expect(h.persisted).toEqual([]);
    expect(h.published).toEqual([]);
  });
});
