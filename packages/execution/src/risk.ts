import type { Redis } from "ioredis";
import { fromUnits, toUnits } from "@arb/shared";
import { GLOBAL_KILL_SWITCH_KEY, getKillSwitch, userKillSwitchKey } from "./killswitch";

/**
 * RiskManagementService (P5.14). Runs at execution time, on numbers simulated at the latest block, in addition
 * to the on-chain operator limits of the user's executor (ADR-010). Order: kill switches → strategy state →
 * allow-lists → size / slippage / profit / gas price → circuit breaker → daily budgets (reserved atomically).
 *
 * Daily budgets, per UTC day, in Redis (atomic, shared by every worker) and seeded from Postgres when missing
 * so a Redis restart cannot reset a limit:
 *  - gas spend per strategy (maxGasSpendDaily, wei; counted in gwei, rounded up),
 *  - USD spend per user (dailySpendLimitUsd = gas cost in USD across the user's strategies; micro-USD, rounded up).
 * A check reserves the worst case (gasLimit × maxFeePerGas + L1 fee); the tracker settles it to the actual cost
 * from the receipt (or releases it if the tx never landed).
 */
export interface RiskStrategy {
  id: string;
  userId: string;
  mode: string;
  status: string;
  config: {
    minNetProfitUsd: string;
    maxTradeSize: bigint;
    maxGasPriceWei: bigint;
    maxGasSpendDaily: bigint;
    maxSlippageBps: number;
    dailySpendLimitUsd: string;
    allowedTokens: string[];
    allowedDexes: string[];
    allowedNetworks: number[];
  };
}

export interface RiskInput {
  strategy: RiskStrategy;
  chainId: number;
  tokens: readonly string[];
  dexes: readonly string[];
  amountIn: bigint;
  /** Net profit of the simulated trade in USD (decimal string), null when unpriced. */
  netProfitUsd: string | null;
  requestedSlippageBps: number;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  l1FeeWei: bigint;
  /** USD per native token, 1e18 fixed point (on-chain pool prices). */
  nativeUsd: bigint;
}

export type RiskCode =
  | "KILL_SWITCH"
  | "USER_KILL_SWITCH"
  | "STRATEGY_NOT_ACTIVE"
  | "NOT_AUTOMATED"
  | "NETWORK_NOT_ALLOWED"
  | "TOKEN_NOT_ALLOWED"
  | "DEX_NOT_ALLOWED"
  | "ABOVE_MAX_TRADE"
  | "SLIPPAGE_ABOVE_MAX"
  | "BELOW_MIN_PROFIT"
  | "GAS_PRICE_ABOVE_MAX"
  | "CIRCUIT_BREAKER"
  | "DAILY_GAS_BUDGET"
  | "DAILY_USD_BUDGET";

export interface Reservation {
  gasKey: string;
  usdKey: string;
  gasGwei: number;
  usdMicros: number;
}

export type RiskDecision = { ok: true; reservation: Reservation } | { ok: false; code: RiskCode; detail: string };

/** Seeds missing counters from durable records (actual spend today). */
export type SpendLoader = (q: {
  strategyId: string;
  userId: string;
  since: Date;
}) => Promise<{ gasWei: bigint; gasUsd: string }>;

const GWEI = 1_000_000_000n;
const DAY_TTL_SECONDS = 2 * 86_400;
export const DEFAULT_MAX_CONSECUTIVE_REVERTS = 3;

const ceilDiv = (a: bigint, b: bigint) => (a <= 0n ? 0n : (a + b - 1n) / b);
/** bigint → Lua-safe integer (counters stay far below 2^53 in gwei / micro-USD). */
function safeInt(v: bigint, what: string): number {
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`${what} too large for a risk counter`);
  return Number(v); // float-ok: guarded ≤ 2^53, integer counter for Redis
}

/** Limits clamp to the counter range: "unlimited" budgets (maxUint256) mean no practical cap. */
function clampInt(v: bigint): number {
  return v > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : safeInt(v, "limit");
}

/** Exact decimal comparison (no floats): sign of a − b. */
export function compareUsd(a: string, b: string): number {
  const d = toUnits(a, 18) - toUnits(b, 18);
  return d === 0n ? 0 : d > 0n ? 1 : -1;
}

// Check both budgets, then reserve both, or neither (atomic).
const RESERVE_LUA = `
local g = tonumber(redis.call('GET', KEYS[1]) or '0')
local u = tonumber(redis.call('GET', KEYS[2]) or '0')
local gAdd, gLim, uAdd, uLim = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
if g + gAdd > gLim then return {0, 'gas', g} end
if u + uAdd > uLim then return {0, 'usd', u} end
redis.call('INCRBY', KEYS[1], gAdd)
redis.call('INCRBY', KEYS[2], uAdd)
redis.call('EXPIRE', KEYS[1], ARGV[5])
redis.call('EXPIRE', KEYS[2], ARGV[5])
return {1, 'ok', 0}`;

const no = (code: RiskCode, detail: string): RiskDecision => ({ ok: false, code, detail });

export class RiskManagementService {
  constructor(
    private readonly redis: Redis,
    private readonly loadSpend: SpendLoader,
    private readonly opts: { maxConsecutiveReverts?: number; now?: () => Date } = {},
  ) {}

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  private dayKey(): { day: string; since: Date } {
    const n = this.now();
    const since = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate()));
    return { day: since.toISOString().slice(0, 10).replaceAll("-", ""), since };
  }

  static breakerKey(strategyId: string) {
    return `risk:cb:${strategyId}`;
  }

  /** Worst-case cost of the tx in wei. */
  static worstCaseWei(i: Pick<RiskInput, "gasLimit" | "maxFeePerGas" | "l1FeeWei">): bigint {
    return i.gasLimit * i.maxFeePerGas + i.l1FeeWei;
  }

  async check(i: RiskInput): Promise<RiskDecision> {
    const s = i.strategy;
    const c = s.config;

    const [global, mine] = await Promise.all([
      getKillSwitch(this.redis, GLOBAL_KILL_SWITCH_KEY),
      getKillSwitch(this.redis, userKillSwitchKey(s.userId)),
    ]);
    if (global.enabled) return no("KILL_SWITCH", global.reason ?? "platform kill switch");
    if (mine.enabled) return no("USER_KILL_SWITCH", mine.reason ?? "user kill switch");
    if (s.mode !== "AUTOMATED") return no("NOT_AUTOMATED", `strategy mode ${s.mode}`);
    if (s.status !== "ACTIVE") return no("STRATEGY_NOT_ACTIVE", `strategy is ${s.status}`);

    if (!c.allowedNetworks.includes(i.chainId)) return no("NETWORK_NOT_ALLOWED", `chain ${i.chainId}`);
    const tokens = new Set(c.allowedTokens.map((t) => t.toLowerCase()));
    const badToken = i.tokens.find((t) => !tokens.has(t.toLowerCase()));
    if (badToken) return no("TOKEN_NOT_ALLOWED", badToken);
    const badDex = c.allowedDexes.length ? i.dexes.find((d) => !c.allowedDexes.includes(d)) : undefined;
    if (badDex) return no("DEX_NOT_ALLOWED", badDex);

    if (i.amountIn > c.maxTradeSize) return no("ABOVE_MAX_TRADE", `${i.amountIn} > ${c.maxTradeSize}`);
    if (i.requestedSlippageBps > c.maxSlippageBps)
      return no("SLIPPAGE_ABOVE_MAX", `${i.requestedSlippageBps} > ${c.maxSlippageBps} bps`);
    if (i.netProfitUsd === null || compareUsd(i.netProfitUsd, c.minNetProfitUsd) < 0) {
      return no("BELOW_MIN_PROFIT", `${i.netProfitUsd ?? "unpriced"} < ${c.minNetProfitUsd} USD`);
    }
    if (i.maxFeePerGas > c.maxGasPriceWei)
      return no("GAS_PRICE_ABOVE_MAX", `${i.maxFeePerGas} > ${c.maxGasPriceWei} wei`);

    const reverts = Number((await this.redis.get(RiskManagementService.breakerKey(s.id))) ?? "0"); // float-ok: small counter
    const maxReverts = this.opts.maxConsecutiveReverts ?? DEFAULT_MAX_CONSECUTIVE_REVERTS;
    if (reverts >= maxReverts) return no("CIRCUIT_BREAKER", `${reverts} consecutive reverts`);

    // Daily budgets: worst case reserved atomically against both counters.
    const { day, since } = this.dayKey();
    const gasKey = `risk:spend:gas:${s.id}:${day}`;
    const usdKey = `risk:spend:usd:${s.userId}:${day}`;
    await this.seed(gasKey, usdKey, s, since);
    const worstWei = RiskManagementService.worstCaseWei(i);
    const gasGwei = safeInt(ceilDiv(worstWei, GWEI), "gas reservation");
    const usdMicros = safeInt(ceilDiv(worstWei * i.nativeUsd, 10n ** 30n), "USD reservation"); // wei·(USD·1e18)/1e18 → USD·1e6
    const gasLimit = clampInt(c.maxGasSpendDaily / GWEI);
    const usdLimit = clampInt(toUnits(c.dailySpendLimitUsd, 6));
    const raw: unknown = await this.redis.eval(
      RESERVE_LUA,
      2,
      gasKey,
      usdKey,
      gasGwei,
      gasLimit,
      usdMicros,
      usdLimit,
      DAY_TTL_SECONDS,
    );
    if (!Array.isArray(raw) || raw.length !== 3) throw new Error("unexpected risk script reply");
    const r: [unknown, unknown, unknown] = [raw[0], raw[1], raw[2]];
    if (r[0] !== 1) {
      return r[1] === "gas"
        ? no("DAILY_GAS_BUDGET", `spent ${String(r[2])} gwei of ${gasLimit} today; this trade may cost ${gasGwei}`)
        : no("DAILY_USD_BUDGET", `spent $${fromUnits(BigInt(String(r[2])), 6)} of $${c.dailySpendLimitUsd} today`);
    }
    return { ok: true, reservation: { gasKey, usdKey, gasGwei, usdMicros } };
  }

  /** Seed today's counters from actual spend if absent (SET NX: concurrent seeders can't double count). */
  private async seed(gasKey: string, usdKey: string, s: RiskStrategy, since: Date): Promise<void> {
    const [g, u] = await this.redis.mget(gasKey, usdKey);
    if (g !== null && u !== null) return;
    const spent = await this.loadSpend({ strategyId: s.id, userId: s.userId, since });
    if (g === null)
      await this.redis.set(gasKey, safeInt(ceilDiv(spent.gasWei, GWEI), "gas spent"), "EX", DAY_TTL_SECONDS, "NX");
    if (u === null)
      await this.redis.set(usdKey, safeInt(toUnits(spent.gasUsd, 6), "USD spent"), "EX", DAY_TTL_SECONDS, "NX");
  }

  /** Replace the reservation with the actual cost (receipt), or release it entirely (`actualWei` = 0). */
  async settle(res: Reservation, actualWei: bigint, nativeUsd: bigint): Promise<void> {
    const gas = safeInt(ceilDiv(actualWei, GWEI), "gas actual") - res.gasGwei;
    const usd = safeInt(ceilDiv(actualWei * nativeUsd, 10n ** 30n), "USD actual") - res.usdMicros;
    await this.redis.multi().incrby(res.gasKey, gas).incrby(res.usdKey, usd).exec();
  }

  release(res: Reservation): Promise<void> {
    return this.settle(res, 0n, 0n);
  }

  /** Circuit breaker bookkeeping. Returns true when this revert trips it (the caller pauses the strategy). */
  async recordOutcome(strategyId: string, reverted: boolean): Promise<boolean> {
    const key = RiskManagementService.breakerKey(strategyId);
    if (!reverted) {
      await this.redis.del(key);
      return false;
    }
    const n = await this.redis.incr(key);
    await this.redis.expire(key, 7 * 86_400);
    return n === (this.opts.maxConsecutiveReverts ?? DEFAULT_MAX_CONSECUTIVE_REVERTS);
  }

  /** Re-arm after a human looked at it (strategy restarted). */
  resetBreaker(strategyId: string): Promise<number> {
    return this.redis.del(RiskManagementService.breakerKey(strategyId));
  }

  // Reservations by tx hash, so the tracker can settle them after a restart (P5.17).
  async saveReservation(hash: string, res: Reservation, nativeUsd: bigint): Promise<void> {
    await this.redis.set(
      `risk:resv:${hash.toLowerCase()}`,
      JSON.stringify({ ...res, nativeUsd: nativeUsd.toString() }),
      "EX",
      DAY_TTL_SECONDS,
    );
  }

  async takeReservation(hash: string): Promise<{ res: Reservation; nativeUsd: bigint } | null> {
    const key = `risk:resv:${hash.toLowerCase()}`;
    const raw = await this.redis.get(key);
    if (!raw) return null;
    await this.redis.del(key);
    const v: unknown = JSON.parse(raw);
    if (
      typeof v !== "object" ||
      v === null ||
      !("gasKey" in v) ||
      !("usdKey" in v) ||
      !("gasGwei" in v) ||
      !("usdMicros" in v) ||
      !("nativeUsd" in v)
    ) {
      return null;
    }
    const { gasKey, usdKey, gasGwei, usdMicros, nativeUsd } = v;
    if (
      typeof gasKey !== "string" ||
      typeof usdKey !== "string" ||
      typeof gasGwei !== "number" ||
      typeof usdMicros !== "number" ||
      typeof nativeUsd !== "string"
    ) {
      return null;
    }
    return { res: { gasKey, usdKey, gasGwei, usdMicros }, nativeUsd: BigInt(nativeUsd) };
  }
}
