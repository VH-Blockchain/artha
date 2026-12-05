/**
 * Performance benchmark (Phase 3 test plan): stage-1 search over 2,000 pools must take < 200 ms per
 * block. Results are recorded in docs/performance.md. Run: pnpm --filter @arb/engine bench
 *
 * Synthetic, hub-heavy market (like real DEX graphs): 400 tokens and 4 base tokens. Most pools pair a
 * token with a base, some pair two non-base tokens, and the prices are consistent apart from small
 * noise. Per block, 5% of pools change.
 */
/* oxlint-disable no-console -- benchmark output */
import { describe, expect, it } from "vitest";
import type { PoolState } from "@arb/dex-adapters";
import { engineConfig } from "./config";
import { CycleIndex } from "./cycles";
import { ArbEngine } from "./engine";
import { selectPools, TokenGraph } from "./graph";
import { E18, lookup, token, v2Pool } from "./test-helpers";

/** Deterministic PRNG (mulberry32) so runs are comparable. */
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function market(pools: number, tokens: number, seed = 7) {
  const rand = rng(seed);
  const bases = [1, 2, 3, 4].map((i) => token(0x100 + i));
  const others = Array.from({ length: tokens }, (_, i) => token(0x1000 + i));
  // Price of each token in "units" (1e18 base per whole token), all 18 decimals.
  const price = new Map<string, bigint>();
  for (const b of bases) price.set(b, E18);
  for (const t of others) price.set(t, BigInt(1 + Math.trunc(rand() * 5_000)) * 10n ** 15n); // float-ok: synthetic fixture
  const states: PoolState[] = [];
  const pick = <T>(xs: T[]) => xs[Math.trunc(rand() * xs.length)]!; // float-ok: synthetic fixture
  while (states.length < pools) {
    const r = rand();
    const [a, b] =
      r < 0.1 ? [pick(bases), pick(bases)] : r < 0.8 ? [pick(others), pick(bases)] : [pick(others), pick(others)];
    if (a === b) continue;
    const depth = BigInt(1_000 + Math.trunc(rand() * 1_000_000)) * E18; // float-ok: synthetic fixture
    const noise = BigInt(9_900 + Math.trunc(rand() * 200)); // ±1%, float-ok: synthetic fixture
    const ra = (depth * E18) / price.get(a)!;
    const rb = (((depth * E18) / price.get(b)!) * noise) / 10_000n;
    states.push(v2Pool(a, b, ra, rb, { blockNumber: 1n }));
  }
  return { bases, states, allowed: new Set([...bases, ...others].map((t) => t.toLowerCase())), price };
}

const median = (xs: number[]) => xs.toSorted((a, b) => a - b)[xs.length >> 1]!;

describe("benchmark: 2,000 pools", () => {
  it("stage-1 search per block < 200 ms", () => {
    const { bases, states, allowed, price } = market(2_000, 400);
    const cfg = engineConfig({ minLiquidityUsd: 0n, maxPoolsPerPair: 6, maxDepth: 3, candidateThresholdBps: 1 });

    let t = performance.now();
    const selected = selectPools(states, {
      allowedTokens: allowed,
      liquidityUsd: () => 1n,
      minLiquidityUsd: 0n,
      maxPoolsPerPair: cfg.maxPoolsPerPair,
    });
    const graph = new TokenGraph(selected);
    const index = new CycleIndex(graph, bases, cfg.maxDepth, cfg.maxCachedCycles);
    const buildMs = performance.now() - t;

    const rand = rng(11);
    const blockSearch: number[] = [];
    for (let block = 0; block < 20; block++) {
      // 5% of pools move by up to ±0.5%.
      const changed = Array.from({ length: 100 }, () => selected[Math.trunc(rand() * selected.length)]!); // float-ok: fixture
      // oxlint-disable-next-line no-map-spread -- fixtures: a moved copy, the original must stay intact
      const moved = changed.map(
        (s) =>
          s.kind === "V2" ? { ...s, reserve0: (s.reserve0 * BigInt(9_950 + Math.trunc(rand() * 100))) / 10_000n } : s, // float-ok: fixture
      );
      t = performance.now();
      graph.update(moved);
      index.candidates({
        changed: moved.map((s) => s.pool.address.toLowerCase()),
        thresholdBps: 1,
        limit: cfg.maxCandidatesPerBlock,
      });
      blockSearch.push(performance.now() - t);
    }

    t = performance.now();
    const full = index.candidates({ thresholdBps: 1, limit: cfg.maxCandidatesPerBlock });
    const fullSearchMs = performance.now() - t;

    // Whole pipeline, including exact simulation and sizing of up to 50 candidates.
    const engine = new ArbEngine({
      chainId: 1,
      adapters: lookup,
      config: cfg,
      baseTokens: bases,
      allowedTokens: allowed,
      wrappedNative: bases[0]!,
      tokens: new Map(
        [...allowed].map((a) => [
          a,
          { decimals: 18, risk: { allowlisted: true, blacklistable: false, upgradeableProxy: false } },
        ]),
      ),
    });
    const prices = new Map([...price].map(([k, v]) => [k.toLowerCase(), v]));
    const block = {
      blockNumber: 2n,
      states,
      prices,
      gas: { baseFeePerGas: 10n ** 9n, priorityFeePerGas: 0n, l1DataFeeWei: 0n },
      flashProviders: [],
      now: new Date(0),
    };
    engine.evaluate(block); // first call builds
    t = performance.now();
    const res = engine.evaluate(block);
    const pipelineMs = performance.now() - t;

    console.log(
      JSON.stringify(
        {
          pools: states.length,
          poolsAfterPerPairLimit: selected.length,
          cycles: index.cycles.length,
          buildMs: +buildMs.toFixed(1), // float-ok: report formatting
          incrementalSearchMedianMs: +median(blockSearch).toFixed(2), // float-ok: report formatting
          incrementalSearchMaxMs: +Math.max(...blockSearch).toFixed(2), // float-ok: report formatting
          fullSearchMs: +fullSearchMs.toFixed(2), // float-ok: report formatting
          fullCandidates: full.length,
          pipelineMs: +pipelineMs.toFixed(1), // float-ok: report formatting
          pipelineStats: res.stats,
        },
        null,
        2,
      ),
    );
    expect(index.truncated).toBe(false);
    expect(median(blockSearch)).toBeLessThan(200);
    expect(fullSearchMs).toBeLessThan(200);
  }, 120_000);
});
