import { describe, expect, it } from "vitest";
import { BaseError, encodeErrorResult, encodeFunctionResult, parseAbi } from "viem";
import { engineConfig } from "./config";
import { CycleIndex, cycleKey, findCycles } from "./cycles";
import { ArbEngine, type BlockInput } from "./engine";
import { cheapestFlash, flashFee, type FlashProvider } from "./flash";
import { TokenGraph } from "./graph";
import { isqrt, optimalTwoV2, sizeRoute, ternaryMax } from "./optimize";
import { calculateProfit, nativeToStartRatio } from "./profit";
import { rankOpportunities } from "./rank";
import { scoreRisk } from "./risk";
import { EXECUTOR_ABI, parseRevert, SimulationService } from "./simulation-service";
import { simulateRoute } from "./simulate";
import { expiresAt, isStale, minValidBlock } from "./staleness";
import { E18, lookup, token, v2Pool } from "./test-helpers";

const WETH = token(0xe1);
const USDC = token(0xc1);
const DAI = token(0xd1);
const decimals = { [USDC.toLowerCase()]: 6 };
const U6 = 10n ** 6n;

describe("ProfitCalculator (hand-computed)", () => {
  it("matches the worked example", () => {
    // 10,000 USDC in, 10,100 USDC out → gross 100 USDC = 100_000_000 raw.
    // gas: 2 hops × 90k + 60k overhead = 240,000 units × (10 + 1) gwei = 2.64e15 wei.
    // ETH $3000, USDC $1, 6 decimals → 3000e6 raw per 1e18 wei → 2.64e15 × 3e-9 = 7,920,000 raw ($7.92).
    // Aave 5 bps on 1e10: (1e10·5 + 5000) / 1e4 = 5,000,000 (half-up of 5,000,000.5 → 5,000,000).
    // net = 100,000,000 − 7,920,000 − 5,000,000 = 87,080,000 ($87.08) → profitBps = ⌊87.08⌋ = 87.
    // minProfit = max(1 USDC, 50% × net) = 43,540,000. minOut = expected × 9950 / 10000.
    const flash = flashFee({ key: "aave-v3", premiumBps: 5n, overheadGas: 0n }, 10_000n * U6);
    expect(flash).toBe(5_000_000n);
    const b = calculateProfit({
      initialCapital: 10_000n * U6,
      finalOutput: 10_100n * U6,
      hops: [
        { feeAmount: 30_000_000n, expectedOut: 3_333_333_333_333_333_333n, gas: 90_000n },
        { feeAmount: 10_000_000_000_000_000n, expectedOut: 10_100n * U6, gas: 90_000n },
      ],
      executorOverheadGas: 60_000n,
      flashLoanOverheadGas: 0n,
      baseFeePerGas: 10_000_000_000n,
      priorityFeePerGas: 1_000_000_000n,
      l1DataFeeWei: 0n,
      nativeToStart: nativeToStartRatio(3_000n * E18, E18, 6)!,
      flashLoanFee: flash,
      otherCosts: 0n,
      minNetProfit: 1n * U6,
      safetyFactorBps: 5_000n,
      maxSlippageBps: 50n,
      blockNumber: 7n,
      estimatedAt: new Date(0),
    });
    expect(b).toMatchObject({
      grossProfit: 100_000_000n,
      gasUnits: 240_000n,
      gasPriceWei: 11_000_000_000n,
      gasCostNative: 2_640_000_000_000_000n,
      gasCostInToken: 7_920_000n,
      netProfit: 87_080_000n,
      profitBps: 87n,
      minProfit: 43_540_000n,
      minOutPerHop: [3_316_666_666_666_666_666n, 10_049_500_000n],
      dexFees: [30_000_000n, 10_000_000_000_000_000n],
    });
  });

  it("rounds costs up and floors minProfit at the strategy minimum plus gas when net is negative", () => {
    const b = calculateProfit({
      initialCapital: 100n,
      finalOutput: 101n,
      hops: [{ feeAmount: 0n, expectedOut: 101n, gas: 1n }],
      executorOverheadGas: 0n,
      flashLoanOverheadGas: 0n,
      baseFeePerGas: 1n,
      priorityFeePerGas: 0n,
      l1DataFeeWei: 0n,
      nativeToStart: { num: 1n, den: 3n }, // 1 wei → ⅓ raw, rounded up to 1
      flashLoanFee: 1n,
      otherCosts: 0n,
      minNetProfit: 5n,
      safetyFactorBps: 5_000n,
      maxSlippageBps: 0n,
      blockNumber: 1n,
      estimatedAt: new Date(0),
    });
    expect(b.gasCostInToken).toBe(1n);
    expect(b.netProfit).toBe(-1n);
    // The contract checks profit before gas: a net floor of 5 needs 5 + gas (1) on-chain.
    expect(b.minProfit).toBe(6n);
  });
});

describe("flash loans", () => {
  it("reproduces Balancer mulUp and Aave half-up rounding, and picks the cheapest", () => {
    const bal: FlashProvider = { key: "balancer-v2", feeWad: 10n ** 15n, overheadGas: 30_000n }; // 0.1%
    expect(flashFee(bal, 1_001n)).toBe(2n); // 1.001 → up
    expect(flashFee({ ...bal, feeWad: 0n }, 10n ** 30n)).toBe(0n);
    expect(flashFee({ key: "aave-v3", premiumBps: 5n, overheadGas: 0n }, 1_000n)).toBe(1n); // 0.5 → 1
    const free: FlashProvider = { key: "balancer-v2", feeWad: 0n, overheadGas: 30_000n };
    const aave: FlashProvider = { key: "aave-v3", premiumBps: 5n, overheadGas: 50_000n };
    expect(cheapestFlash([aave, free], 10n ** 18n, (g) => g)).toMatchObject({ mode: "FLASH_BALANCER", fee: 0n });
    expect(cheapestFlash([], 1n, (g) => g)).toBeNull();
  });
});

describe("optimizer", () => {
  // USDC→WETH on A at $3000, WETH→USDC on B at $3100.
  const A = v2Pool(USDC, WETH, 3_000_000n * U6, 1_000n * E18, { decimals });
  const B = v2Pool(USDC, WETH, 3_100_000n * U6, 1_000n * E18, { decimals });
  const states = new Map([A, B].map((s) => [s.pool.address.toLowerCase(), s]));
  const graph = new TokenGraph([A, B]);
  const cycle = new CycleIndex(graph, [USDC], 2, 100).cycles.find((c) => c.edges[0]!.pool === A.pool)!;
  const profit = (x: bigint) => {
    const r = simulateRoute(cycle, x, states, lookup);
    return r.amountOut - r.amountIn;
  };

  it("isqrt is the integer square root", () => {
    for (const n of [0n, 1n, 2n, 3n, 4n, 15n, 16n, 10n ** 40n + 7n]) {
      const r = isqrt(n);
      expect(r * r <= n && (r + 1n) * (r + 1n) > n).toBe(true);
    }
  });

  it("closed form for 2×V2 hits the brute-force optimum (± rounding dust)", () => {
    const x = optimalTwoV2(A, B, USDC)!;
    expect(x).toBeGreaterThan(0n);
    const best = profit(x);
    expect(best).toBeGreaterThan(0n);
    for (const k of [1n, 10n, 1_000n, 100_000n]) {
      for (const y of [x - (x * k) / 1_000_000n, x + (x * k) / 1_000_000n])
        expect(profit(y)).toBeLessThanOrEqual(best + 1n);
    }
    expect(optimalTwoV2(A, A, USDC)).toBeNull(); // same price, fees ⇒ no profit
  });

  it("ternary search agrees with the closed form", () => {
    const sized = sizeRoute(cycle, states, lookup, { min: U6, max: 10_000_000n * U6 })!;
    expect(sized.method).toBe("closed-form");
    const ternary = ternaryMax((x) => simulateRoute(cycle, x, states, lookup), U6, 1_000_000n * U6)!;
    const diff = sized.grossProfit - (ternary.amountOut - ternary.amountIn);
    expect(diff >= -1n && diff * 1_000_000n <= sized.grossProfit).toBe(true); // within 1 ppm
  });
});

describe("cycle search", () => {
  // Balanced triangle except USDC/DAI, which is planted 2% off.
  const uw = v2Pool(USDC, WETH, 3_000_000n * U6, 1_000n * E18, { decimals });
  const dw = v2Pool(DAI, WETH, 3_000_000n * E18, 1_000n * E18);
  const ud = v2Pool(USDC, DAI, 1_000_000n * U6, 1_020_000n * E18, { decimals });
  const fair = v2Pool(USDC, DAI, 1_000_000n * U6, 1_000_000n * E18, { decimals });

  it("finds the planted triangle, from both index and pruned DFS, and nothing in a fair market", () => {
    const g = new TokenGraph([uw, dw, ud]);
    const idx = new CycleIndex(g, [WETH, USDC, DAI], 3, 1_000);
    // 3 pools × 2 directions as triangles, deduped across start tokens.
    expect(idx.cycles.filter((c) => c.kind === "TRIANGULAR")).toHaveLength(2);
    const cands = idx.candidates({ thresholdBps: 1, limit: 10 });
    expect(cands).toHaveLength(1);
    expect(cands[0]!.cycle.startToken).toBe(WETH); // first base token wins the rotation
    expect(
      findCycles(g, { baseTokens: [WETH, USDC, DAI], maxDepth: 3, thresholdBps: 1, limit: 10 }).map((c) => c.cycle.key),
    ).toEqual(cands.map((c) => c.cycle.key));

    const flat = new TokenGraph([uw, dw, fair]);
    expect(new CycleIndex(flat, [WETH], 3, 1_000).candidates({ thresholdBps: 1, limit: 10 })).toEqual([]);
  });

  it("re-scores only cycles through changed pools, after an incremental update", () => {
    const g = new TokenGraph([uw, dw, fair]);
    const idx = new CycleIndex(g, [WETH], 3, 1_000);
    expect(idx.affected([uw.pool.address]).length).toBe(idx.cycles.length); // all triangles use uw
    const moved = { ...fair, reserve1: 1_030_000n * E18 };
    expect(g.update([moved])).toBe(1);
    expect(idx.candidates({ changed: [fair.pool.address.toLowerCase()], thresholdBps: 1, limit: 10 })).toHaveLength(1);
  });

  it("keys cycles rotation-invariantly but direction-sensitively", () => {
    const g = new TokenGraph([uw, dw, ud]);
    const [c1, c2] = new CycleIndex(g, [WETH], 3, 1_000).cycles.filter((c) => c.kind === "TRIANGULAR");
    const rotated = [...c1!.edges.slice(1), c1!.edges[0]!];
    expect(cycleKey(rotated)).toBe(c1!.key);
    expect(c2!.key).not.toBe(c1!.key);
  });

  it("stops at maxCycles and flags truncation", () => {
    const g = new TokenGraph([uw, dw, ud, fair]);
    expect(new CycleIndex(g, [WETH], 3, 2).truncated).toBe(true);
  });
});

describe("staleness, risk, ranking", () => {
  it("expires after maxAgeBlocks", () => {
    expect(isStale(100n, 103n, 3n)).toBe(false);
    expect(isStale(100n, 104n, 3n)).toBe(true);
    expect(minValidBlock(104n, 3n)).toBe(101n);
    expect(expiresAt(new Date(0), 3n, 12_000).getTime()).toBe(48_000);
  });

  it("scores risk with reasons", () => {
    const hop = {
      pool: v2Pool(USDC, WETH, 1n, 1n).pool,
      tokenIn: USDC,
      tokenOut: WETH,
      amountIn: 1n,
      amountOut: 1n,
      priceImpactBps: 40,
      feeAmount: 0n,
      ticksCrossed: 0,
      gas: 1n,
      v3WindowMarginWords: 0,
      stateBlock: 98n,
    };
    const r = scoreRisk({
      hops: [hop, { ...hop, tokenIn: WETH, tokenOut: USDC, priceImpactBps: 0, v3WindowMarginWords: null }],
      poolLiquidityUsd: [10_000_000n * E18, 60_000n * E18],
      tokens: new Map([
        [USDC.toLowerCase(), { allowlisted: true, blacklistable: true, upgradeableProxy: true }],
        [WETH.toLowerCase(), { allowlisted: true, blacklistable: false, upgradeableProxy: false }],
      ]),
      currentBlock: 100n,
    });
    expect(r.reasons.map((x) => [x.code, x.points])).toEqual([
      ["THIN_POOL", 25],
      ["PRICE_IMPACT", 10],
      ["BLACKLISTABLE_TOKEN", 3],
      ["UPGRADEABLE_TOKEN", 2],
      ["STALE_STATE", 10],
      ["TICK_WINDOW", 15],
    ]);
    expect(r.score).toBe(65);
  });

  it("ranks by USD profit, then risk, and dedupes equivalent routes", () => {
    const r = rankOpportunities([
      { routeKey: "a", netProfitUsd: 5n, riskScore: 10, hops: 2 },
      { routeKey: "b", netProfitUsd: 9n, riskScore: 50, hops: 3 },
      { routeKey: "a", netProfitUsd: 7n, riskScore: 10, hops: 2 },
      { routeKey: "c", netProfitUsd: 7n, riskScore: 5, hops: 2 },
    ]);
    expect(r.map((x) => [x.routeKey, x.netProfitUsd])).toEqual([
      ["b", 9n],
      ["c", 7n],
      ["a", 7n],
    ]);
  });
});

describe("ArbEngine end to end (synthetic pools)", () => {
  const uw = v2Pool(USDC, WETH, 30_000_000n * U6, 10_000n * E18, { decimals });
  const dw = v2Pool(DAI, WETH, 30_000_000n * E18, 10_000n * E18);
  const ud = v2Pool(USDC, DAI, 5_000_000n * U6, 5_100_000n * E18, { decimals }); // DAI 2% cheap
  const setup = {
    chainId: 1,
    adapters: lookup,
    config: engineConfig({ minLiquidityUsd: 0n, minRebuildIntervalMs: 0 }),
    baseTokens: [WETH, USDC, DAI],
    allowedTokens: new Set([WETH, USDC, DAI].map((t) => t.toLowerCase())),
    wrappedNative: WETH,
    tokens: new Map([
      [
        WETH.toLowerCase(),
        { decimals: 18, risk: { allowlisted: true, blacklistable: false, upgradeableProxy: false } },
      ],
      [USDC.toLowerCase(), { decimals: 6, risk: { allowlisted: true, blacklistable: true, upgradeableProxy: true } }],
      [DAI.toLowerCase(), { decimals: 18, risk: { allowlisted: true, blacklistable: false, upgradeableProxy: false } }],
    ]),
  };
  const input = (states = [uw, dw, ud], over: Partial<BlockInput> = {}): BlockInput => ({
    blockNumber: 100n,
    states,
    prices: new Map([
      [WETH.toLowerCase(), 3_000n * E18],
      [USDC.toLowerCase(), E18],
      [DAI.toLowerCase(), E18],
    ]),
    gas: { baseFeePerGas: 10n ** 9n, priorityFeePerGas: 10n ** 8n, l1DataFeeWei: 0n },
    flashProviders: [{ key: "balancer-v2", feeWad: 0n, overheadGas: 30_000n }],
    now: new Date(0),
    ...over,
  });

  it("detects the planted discrepancy with a consistent breakdown", () => {
    const engine = new ArbEngine(setup);
    const { opportunities, stats } = engine.evaluate(input());
    expect(stats.rebuilt).toBe(true);
    expect(opportunities.length).toBeGreaterThan(0);
    const best = opportunities[0]!;
    const b = best.breakdown;
    expect(best.funding).toBe("FLASH_BALANCER");
    expect(b.netProfit).toBe(b.grossProfit - b.gasCostInToken - b.flashLoanFee - b.otherCosts);
    expect(b.netProfit).toBeGreaterThan(0n);
    expect(best.userFunded.netProfit).toBeGreaterThan(b.netProfit); // no flash overhead
    expect(best.sim.hops.map((h) => h.pool.address)).toContain(ud.pool.address);
    expect(best.sim.hops[0]!.amountIn).toBe(b.initialCapital);
    expect(best.sim.hops.at(-1)!.amountOut).toBe(b.finalOutput);
  });

  it("reports nothing in a fair market, and only re-scores changed pools afterwards", () => {
    const fair = { ...ud, reserve1: 5_000_000n * E18 };
    const engine = new ArbEngine(setup);
    expect(engine.evaluate(input([uw, dw, fair])).opportunities).toEqual([]);
    const second = engine.evaluate(input([uw, dw, ud], { changed: new Set([ud.pool.address.toLowerCase()]) }));
    expect(second.stats.rebuilt).toBe(false);
    expect(second.opportunities.length).toBeGreaterThan(0);
  });

  it("rate-limits rebuilds on churn, but lets new pools in after a short guard (P7.6)", () => {
    const engine = new ArbEngine({
      ...setup,
      config: engineConfig({ minLiquidityUsd: 0n, minRebuildIntervalMs: 60_000, minGrowthRebuildIntervalMs: 5_000 }),
    });
    expect(engine.evaluate(input([uw, dw])).stats.rebuilt).toBe(true);
    expect(engine.evaluate(input([uw, dw, ud], { now: new Date(1_000) })).stats.rebuilt).toBe(false); // growth guard
    const grown = engine.evaluate(input([uw, dw, ud], { now: new Date(6_000) }));
    expect(grown.stats.rebuilt).toBe(true); // a new pool joined: rebuilt after 5 s, not 60 s
    expect(grown.opportunities.length).toBeGreaterThan(0); // and the cycle through it is found
    expect(engine.evaluate(input([uw, dw], { now: new Date(7_000) })).stats.rebuilt).toBe(false); // shrink = churn
    expect(engine.evaluate(input([uw, dw], { now: new Date(67_000) })).stats.rebuilt).toBe(true);
  });

  it("drops opportunities that gas eats", () => {
    const engine = new ArbEngine(setup);
    const expensive = input(undefined, { gas: { baseFeePerGas: 10n ** 14n, priorityFeePerGas: 0n, l1DataFeeWei: 0n } });
    expect(engine.evaluate(expensive).opportunities).toEqual([]);
  });
});

const reverting = (data: `0x${string}`) =>
  new SimulationService({
    call: async () => {
      throw new BaseError("execution reverted", { cause: Object.assign(new Error("rpc"), { data }) });
    },
    estimateGas: async () => 0n,
  });

describe("SimulationService", () => {
  const req = {
    executor: token(0xee),
    from: token(0xaa),
    startToken: USDC,
    hops: [{ adapterId: 1, tokenIn: USDC, tokenOut: WETH, minAmountOut: 1n, data: "0x" as const }],
    amountIn: 100n,
    minProfit: 1n,
    deadline: 999n,
    mode: "FLASH_BALANCER" as const,
  };

  it("returns SIMULATED output and gas on success", async () => {
    const svc = new SimulationService({
      call: async () => ({
        data: encodeFunctionResult({ abi: EXECUTOR_ABI, functionName: "executeArb", result: [110n, 9n] }),
      }),
      estimateGas: async () => 210_000n,
    });
    expect(await svc.simulate(req)).toEqual({
      ok: true,
      resultKind: "SIMULATED",
      amountOut: 110n,
      profit: 9n,
      gasEstimate: 210_000n,
    });
  });

  it("decodes custom errors, Error(string) and Panic", async () => {
    const custom = encodeErrorResult({
      abi: EXECUTOR_ABI,
      errorName: "InsufficientProfit",
      args: [1n, 5n],
    });
    expect(await reverting(custom).simulate(req)).toEqual({
      ok: false,
      revert: { kind: "custom", name: "InsufficientProfit", args: [1n, 5n] },
    });
    const errAbi = parseAbi(["error Error(string)", "error Panic(uint256)"]);
    const msg = encodeErrorResult({ abi: errAbi, errorName: "Error", args: ["TRANSFER_FAILED"] });
    expect((await reverting(msg).simulate(req)).ok).toBe(false);
    expect(parseRevert(new BaseError("x", { cause: Object.assign(new Error("y"), { data: msg }) }))).toEqual({
      kind: "error",
      message: "TRANSFER_FAILED",
    });
    const panic = encodeErrorResult({ abi: errAbi, errorName: "Panic", args: [0x11n] });
    expect(parseRevert(new BaseError("x", { cause: Object.assign(new Error("y"), { data: panic }) }))).toEqual({
      kind: "panic",
      code: 0x11n,
    });
    expect(parseRevert(new Error("socket hang up"))).toEqual({ kind: "unknown", message: "socket hang up" });
  });
});
