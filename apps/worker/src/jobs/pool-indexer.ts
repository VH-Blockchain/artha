import type { Address } from "viem";
import {
  type IDexAdapter,
  type PoolMeta,
  type PoolState,
  type PoolVerdict,
  type TokenRiskFlags,
  derivePrices,
  validatePools,
} from "@arb/dex-adapters";
import type { PoolUpsertInput } from "@arb/db";

/**
 * pool-indexer (P2.13): discover → fetch state at one block → USD prices → validate (P2.11, with
 * token safety P2.12 for unknown tokens) → upsert Pool rows. Runs per chain on a schedule. All I/O
 * is injected so the pipeline is unit-tested with fakes; index.ts wires the real clients.
 */
export interface StoredToken {
  isAllowlisted: boolean;
  riskFlags: unknown;
}

export interface PoolIndexerDeps {
  chainId: number;
  adapters: readonly IDexAdapter[];
  allowlist: readonly Address[];
  stables: readonly Address[];
  minLiquidityUsd: bigint;
  /** Re-run token safety after this long (ms). */
  safetyMaxAgeMs: number;
  /**
   * PairCreated scan window per run. A cursor further behind jumps ahead (allowlisted pairs are
   * still found through getPair; only unlisted new pools in the skipped range are missed).
   */
  maxLogScanBlocks: bigint;
  /** At most this many token safety checks per run (each costs several eth_calls). */
  maxSafetyChecksPerRun: number;
  now: () => number;
  pinBlock: () => Promise<bigint>;
  getCursor: () => Promise<bigint | null>;
  setCursor: (block: bigint) => Promise<void>;
  checkAuthenticity: (pools: PoolMeta[], block: bigint) => Promise<Set<string>>;
  checkToken: (token: Address, holder: Address, block: bigint) => Promise<TokenRiskFlags>;
  loadTokens: () => Promise<Map<string, StoredToken>>;
  upsertPools: (pools: PoolUpsertInput[]) => Promise<{ upserted: number; validated: number; newTokens: number }>;
  saveRiskFlags: (token: Address, flags: TokenRiskFlags) => Promise<void>;
}

export interface PoolIndexerResult {
  chainId: number;
  blockNumber: string;
  discovered: number;
  withState: number;
  validated: number;
  safetyChecked: number;
  /** PairCreated scan: none on the first run, failed = provider refused (retried next run). */
  logScan: "none" | "ok" | "failed";
  rejected: Record<string, number>;
}

/** Stored flags that are recent and say safe. */
function freshSafe(flags: unknown, now: number, maxAgeMs: number): boolean | null {
  if (typeof flags !== "object" || flags === null || !("safe" in flags) || !("checkedAt" in flags)) return null;
  const at = typeof flags.checkedAt === "string" ? Date.parse(flags.checkedAt) : Number.NaN;
  if (!Number.isFinite(at) || now - at > maxAgeMs) return null;
  return flags.safe === true;
}

export async function runPoolIndexer(d: PoolIndexerDeps): Promise<PoolIndexerResult> {
  const block = await d.pinBlock();
  const cursor = await d.getCursor();

  // 1. Discover. V2 also scans PairCreated logs since the last run (the first run uses getPair only).
  //    The scan is best effort: if the provider refuses it, discovery falls back to getPair and the
  //    cursor stays put so the next run retries the same range.
  const fromBlock =
    cursor === null ? null : cursor + 1n > block - d.maxLogScanBlocks ? cursor + 1n : block - d.maxLogScanBlocks;
  let logScan: PoolIndexerResult["logScan"] = cursor === null ? "none" : "ok";
  const discovered: PoolMeta[] = [];
  for (const a of d.adapters) {
    const tokens = [...d.allowlist];
    try {
      const range = fromBlock === null ? {} : { fromBlock, toBlock: block };
      // oxlint-disable-next-line no-await-in-loop -- one DEX at a time bounds RPC load
      const found = await a.discoverPools({ tokens, ...range });
      discovered.push(...found);
    } catch (err) {
      if (fromBlock === null) throw err;
      logScan = "failed";
      // oxlint-disable-next-line no-await-in-loop -- see above
      discovered.push(...(await a.discoverPools({ tokens })));
    }
  }
  const unique = [...new Map(discovered.map((p) => [p.address.toLowerCase(), p])).values()];

  // 2. State at the pinned block.
  const states: PoolState[] = [];
  for (const a of d.adapters) {
    const mine = unique.filter((p) => p.dexKey === a.key);
    if (!mine.length) continue;
    // oxlint-disable-next-line no-await-in-loop -- see above
    states.push(...(await a.fetchState(mine, block)));
  }

  // 3. Prices (display/filters only), authenticity.
  const prices = derivePrices(states, d.stables);
  const authentic = await d.checkAuthenticity(unique, block);

  // 4. Token safety for tokens that are neither allowlisted nor freshly checked.
  const stored = await d.loadTokens();
  const allowed = new Set(d.allowlist.map((t) => t.toLowerCase()));
  const toCheck = new Map<string, { token: Address; holder: Address }>();
  for (const p of unique) {
    if (!authentic.has(p.address.toLowerCase())) continue; // never spend RPC on fake pools
    for (const t of [p.token0, p.token1]) {
      const key = t.toLowerCase();
      if (allowed.has(key) || toCheck.has(key)) continue;
      const s = stored.get(key);
      if (s?.isAllowlisted) {
        allowed.add(key);
        continue;
      }
      const fresh = freshSafe(s?.riskFlags, d.now(), d.safetyMaxAgeMs);
      if (fresh === true) allowed.add(key);
      else if (fresh === null) toCheck.set(key, { token: t, holder: p.address });
    }
  }
  const checked: Array<{ token: Address; flags: TokenRiskFlags }> = [];
  for (const { token, holder } of [...toCheck.values()].slice(0, d.maxSafetyChecksPerRun)) {
    // oxlint-disable-next-line no-await-in-loop -- bounded, sequential eth_calls
    const flags = await d.checkToken(token, holder, block);
    checked.push({ token, flags });
    if (flags.safe) allowed.add(token.toLowerCase());
  }

  // 5. Validate and upsert. Pools are stored even when rejected (isValidated=false) so the UI can
  //    explain why, except fake ones, which are dropped. Pools whose state could not be read this
  //    run (RPC trouble) are left untouched: a transient failure must not disable a good pool.
  const verdicts = validatePools({
    pools: unique,
    states,
    authentic,
    allowedTokens: allowed,
    prices,
    minLiquidityUsd: d.minLiquidityUsd,
  });
  const keep = verdicts.filter((v) => !v.reasons.includes("NOT_FROM_FACTORY") && !v.reasons.includes("NO_STATE"));
  await d.upsertPools(keep.map((v) => toUpsert(v)));
  for (const c of checked) {
    // oxlint-disable-next-line no-await-in-loop -- rows exist only after upsertPools created them
    await d.saveRiskFlags(c.token, c.flags);
  }
  if (logScan !== "failed") await d.setCursor(block);

  const rejected: Record<string, number> = {};
  for (const v of verdicts) for (const r of v.reasons) rejected[r] = (rejected[r] ?? 0) + 1;
  return {
    chainId: d.chainId,
    blockNumber: block.toString(),
    discovered: unique.length,
    withState: states.length,
    validated: verdicts.filter((v) => v.ok).length,
    safetyChecked: checked.length,
    logScan,
    rejected,
  };
}

function toUpsert(v: PoolVerdict): PoolUpsertInput {
  const p = v.pool;
  return {
    dexKey: p.dexKey,
    address: p.address,
    token0: { address: p.token0, decimals: p.decimals0 },
    token1: { address: p.token1, decimals: p.decimals1 },
    feeBps: p.feeBps,
    feePips: p.feePips ?? null,
    tickSpacing: p.tickSpacing ?? null,
    poolType: p.type === "UNISWAP_V3" ? "CONCENTRATED_LIQUIDITY" : "CONSTANT_PRODUCT",
    isValidated: v.ok,
  };
}
