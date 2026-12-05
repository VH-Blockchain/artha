import type { Address } from "viem";
import { fromUnits } from "@arb/shared";
import { derivePrices, type PoolMeta, type PoolState } from "@arb/dex-adapters";
import {
  ArbEngine,
  type AdapterLookup,
  breakdownJson,
  type EngineConfig,
  type EngineOpportunity,
  expiresAt,
  type FlashProvider,
  type GasContext,
  minValidBlock,
  type TokenRisk,
} from "@arb/engine";
import type { NewOpportunity } from "@arb/db";

/**
 * Engine job (P3.15), once per refreshed block per chain: read every active pool's state from Redis
 * → find which changed since the last run → ArbEngine (stage 1 + exact stage 2) → upsert ACTIVE
 * opportunities (ESTIMATED) → expire stale ones (P3.12) → publish on `opps:{chainId}`.
 */
export interface EnginePoolRef {
  id: string;
  dexId: string;
  token0Id: string;
  token1Id: string;
  meta: PoolMeta;
}

export interface EngineTokenRef {
  id: string;
  decimals: number;
  allowlisted: boolean;
  riskFlags: unknown;
}

export interface EngineIO {
  chainId: number;
  blockTimeMs: number;
  wrappedNative: Address;
  stables: readonly Address[];
  adapters: AdapterLookup;
  config: EngineConfig;
  loadPools(): Promise<EnginePoolRef[]>;
  /** Keyed by lowercase address. */
  loadTokens(): Promise<Map<string, EngineTokenRef>>;
  readStates(pools: readonly PoolMeta[]): Promise<PoolState[]>;
  gas(): Promise<GasContext>;
  flashProviders(): Promise<FlashProvider[]>;
  persist(o: NewOpportunity & { routeKey: string }): Promise<{ id: string; created: boolean }>;
  expire(minValidBlock: bigint): Promise<string[]>;
  publish(msg: { blockNumber: string; upserted: string[]; created: string[]; expired: string[] }): Promise<void>;
  now(): Date;
}

export interface EngineRunResult {
  chainId: number;
  mode: "skip" | "run";
  blockNumber: string;
  changed: number;
  candidates: number;
  opportunities: number;
  created: number;
  expired: number;
  searchMs: number;
  totalMs: number;
}

function riskOf(t: EngineTokenRef): TokenRisk {
  const f = typeof t.riskFlags === "object" && t.riskFlags !== null ? t.riskFlags : {};
  return {
    allowlisted: t.allowlisted,
    blacklistable: "blacklistable" in f && f.blacklistable === true,
    upgradeableProxy: "upgradeableProxy" in f && f.upgradeableProxy === true,
  };
}

const isSafe = (t: EngineTokenRef) =>
  t.allowlisted ||
  (typeof t.riskFlags === "object" && t.riskFlags !== null && "safe" in t.riskFlags && t.riskFlags.safe === true);

export class EngineRunner {
  private engine: ArbEngine | null = null;
  private tokenKey = "";
  private lastBlock: bigint | null = null;
  private readonly seen = new Map<string, bigint>();

  constructor(private readonly io: EngineIO) {}

  private engineFor(tokens: Map<string, EngineTokenRef>): ArbEngine {
    const key = [...tokens]
      .map(([a, t]) => `${a}:${isSafe(t) ? 1 : 0}`)
      .toSorted()
      .join(",");
    if (this.engine && key === this.tokenKey) return this.engine;
    const allowed = new Set([...tokens].filter(([, t]) => isSafe(t)).map(([a]) => a));
    const baseTokens = [this.io.wrappedNative, ...this.io.stables].filter((t) => allowed.has(t.toLowerCase()));
    this.engine = new ArbEngine({
      chainId: this.io.chainId,
      adapters: this.io.adapters,
      config: this.io.config,
      baseTokens,
      allowedTokens: allowed,
      wrappedNative: this.io.wrappedNative,
      tokens: new Map([...tokens].map(([a, t]) => [a, { decimals: t.decimals, risk: riskOf(t) }])),
    });
    this.tokenKey = key;
    return this.engine;
  }

  async run(): Promise<EngineRunResult> {
    const io = this.io;
    const [pools, tokens] = await Promise.all([io.loadPools(), io.loadTokens()]);
    const states = await io.readStates(pools.map((p) => p.meta));
    const head = states.reduce((m, s) => (s.blockNumber > m ? s.blockNumber : m), 0n);
    const empty = {
      chainId: io.chainId,
      blockNumber: head.toString(),
      changed: 0,
      candidates: 0,
      opportunities: 0,
      created: 0,
      expired: 0,
      searchMs: 0,
      totalMs: 0,
    };
    if (!states.length || (this.lastBlock !== null && head <= this.lastBlock)) return { ...empty, mode: "skip" };

    // Computed here, committed to `seen` only after the run succeeds: if persisting fails (e.g. Postgres
    // down), the retried run sees the same changes instead of finding nothing to re-score (P7.6).
    const changed = new Set<string>();
    for (const s of states) {
      const k = s.pool.address.toLowerCase();
      if ((this.seen.get(k) ?? -1n) < s.blockNumber) changed.add(k);
    }
    const [gas, flashProviders] = await Promise.all([io.gas(), io.flashProviders()]);
    const now = io.now();
    const engine = this.engineFor(tokens);
    const { opportunities, stats } = engine.evaluate({
      blockNumber: head,
      states,
      ...(this.lastBlock === null ? {} : { changed }),
      prices: derivePrices(states, io.stables),
      gas,
      flashProviders,
      now,
    });

    const refs = new Map(pools.map((p) => [p.meta.address.toLowerCase(), p]));
    const upserted: string[] = [];
    const createdIds: string[] = [];
    for (const o of opportunities) {
      const row = toNewOpportunity(o, refs, tokens, io, now);
      if (!row) continue;
      // oxlint-disable-next-line no-await-in-loop -- few rows per block, each its own transaction
      const r = await io.persist(row);
      upserted.push(r.id);
      if (r.created) createdIds.push(r.id);
    }
    const expired = await io.expire(minValidBlock(head, io.config.maxAgeBlocks));
    if (upserted.length || expired.length)
      await io.publish({ blockNumber: head.toString(), upserted, created: createdIds, expired });
    for (const s of states) this.seen.set(s.pool.address.toLowerCase(), s.blockNumber);
    this.lastBlock = head;
    return {
      ...empty,
      mode: "run",
      changed: changed.size,
      candidates: stats.candidates,
      opportunities: opportunities.length,
      created: createdIds.length,
      expired: expired.length,
      searchMs: Math.trunc(stats.searchMs),
      totalMs: Math.trunc(stats.totalMs),
    };
  }
}

export function toNewOpportunity(
  o: EngineOpportunity,
  refs: ReadonlyMap<string, EnginePoolRef>,
  tokens: ReadonlyMap<string, EngineTokenRef>,
  io: Pick<EngineIO, "chainId" | "config" | "blockTimeMs">,
  now: Date,
): (NewOpportunity & { routeKey: string }) | null {
  const start = tokens.get(o.startToken.toLowerCase());
  if (!start) return null;
  const routes: NewOpportunity["routes"] = [];
  for (const [i, h] of o.sim.hops.entries()) {
    const ref = refs.get(h.pool.address.toLowerCase());
    if (!ref) return null;
    const in0 = h.tokenIn.toLowerCase() === ref.meta.token0.toLowerCase();
    routes.push({
      poolId: ref.id,
      dexId: ref.dexId,
      tokenInId: in0 ? ref.token0Id : ref.token1Id,
      tokenOutId: in0 ? ref.token1Id : ref.token0Id,
      amountIn: h.amountIn,
      expectedOut: h.amountOut,
      minOut: o.breakdown.minOutPerHop[i]!,
      feeBps: h.pool.feeBps,
    });
  }
  const b = o.breakdown;
  return {
    networkId: io.chainId,
    routeKey: o.routeKey,
    type: o.kind,
    startTokenId: start.id,
    amountIn: b.initialCapital,
    expectedOut: b.finalOutput,
    grossProfit: b.grossProfit,
    gasCostNative: b.gasCostNative,
    gasCostUsd: fromUnits(o.gasCostUsd, 18),
    flashLoanFee: b.flashLoanFee,
    netProfit: b.netProfit,
    netProfitUsd: fromUnits(o.netProfitUsd, 18),
    profitBps: Number(b.profitBps), // float-ok: bps of a profitable trade, integer well inside 2^53
    slippageBps: Number(io.config.maxSlippageBps), // float-ok: config bps
    priceImpactBps: o.priceImpactBps,
    riskScore: o.riskScore,
    breakdown: {
      ...breakdownJson(b),
      funding: o.funding,
      userFundedNetProfit: o.userFunded.netProfit.toString(),
      sizing: o.sizing,
      riskReasons: o.risk.reasons.map((r) => ({ code: r.code, points: r.points, detail: r.detail })),
      priceSource: "on-chain pool states (derivePrices)",
      minLiquidityUsd: fromUnits(o.minLiquidityUsd, 18),
    },
    blockNumber: o.blockNumber,
    resultKind: "ESTIMATED",
    isDemo: false,
    expiresAt: expiresAt(now, io.config.maxAgeBlocks, io.blockTimeMs),
    routes,
  };
}
