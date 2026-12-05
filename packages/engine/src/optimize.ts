import type { PoolState } from "@arb/dex-adapters";
import type { Cycle } from "./cycles";
import { type AdapterLookup, simulateRoute, type SimulatedRoute, type StateLookup } from "./simulate";

/**
 * Trade-size optimizer (P3.8). Gross profit f(x) = out(x) − x is concave for constant-product and
 * concentrated-liquidity pools, so:
 *  - 2 × V2: closed form, x* = (√(g1·g2·R1in·R1out·R2in·R2out·10⁸) − 10⁸·R1in·R2in) / (g1·(10⁴·R2in + g2·R1out)),
 *    with g = 10000 − feeBps. Derived from out(x) = A·x/(B + C·x), where f′(x*) = 0 ⇔ B + C·x* = √(A·B).
 *  - otherwise: integer ternary search over [lo, hi].
 * Gas does not depend on x (beyond V3 tick crossings), so maximizing gross profit also maximizes
 * net profit up to those crossings. The caller then checks net profit at the chosen size.
 */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new RangeError("isqrt of negative");
  if (n < 2n) return n;
  let x = BigInt(1) << BigInt((n.toString(2).length + 1) >> 1);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** Closed-form optimum for two V2 hops (start → mid → start). null when no size is profitable. */
export function optimalTwoV2(a: PoolState, b: PoolState, tokenIn: string): bigint | null {
  if (a.kind !== "V2" || b.kind !== "V2") return null;
  const aIn0 = a.pool.token0.toLowerCase() === tokenIn.toLowerCase();
  const [r1in, r1out] = aIn0 ? [a.reserve0, a.reserve1] : [a.reserve1, a.reserve0];
  const mid = (aIn0 ? a.pool.token1 : a.pool.token0).toLowerCase();
  const bIn0 = b.pool.token0.toLowerCase() === mid;
  const [r2in, r2out] = bIn0 ? [b.reserve0, b.reserve1] : [b.reserve1, b.reserve0];
  if (r1in === 0n || r1out === 0n || r2in === 0n || r2out === 0n) return null;
  const g1 = 10_000n - BigInt(a.pool.feeBps);
  const g2 = 10_000n - BigInt(b.pool.feeBps);
  const root = isqrt(100_000_000n * g1 * g2 * r1in * r1out * r2in * r2out);
  const num = root - 100_000_000n * r1in * r2in;
  if (num <= 0n) return null;
  const x = num / (g1 * (10_000n * r2in + g2 * r1out));
  return x > 0n ? x : null;
}

export interface SizedRoute {
  sim: SimulatedRoute;
  grossProfit: bigint;
  method: "closed-form" | "ternary";
}

/** f(x) or null when the route cannot be simulated at x (treated as −∞). */
function grossAt(cycle: Cycle, x: bigint, states: StateLookup, adapters: AdapterLookup): SimulatedRoute | null {
  try {
    return simulateRoute(cycle, x, states, adapters);
  } catch {
    return null;
  }
}

const better = (a: SimulatedRoute | null, b: SimulatedRoute | null): boolean =>
  a !== null && (b === null || a.amountOut - a.amountIn > b.amountOut - b.amountIn);

/**
 * Integer ternary search for max f on [lo, hi]. Stops when the bracket is within `relTolPpm` of hi
 * (1 ppm by default: sizing beyond that changes profit by dust), then picks the best of a few points.
 */
export function ternaryMax(
  f: (x: bigint) => SimulatedRoute | null,
  lo: bigint,
  hi: bigint,
  relTolPpm = 1n,
): SimulatedRoute | null {
  let l = lo;
  let h = hi;
  let iterations = 0;
  while (h - l > 2n && (h - l) * 1_000_000n > h * relTolPpm && iterations++ < 400) {
    const third = (h - l) / 3n;
    const m1 = l + third;
    const m2 = h - third;
    if (better(f(m2), f(m1))) l = m1;
    else h = m2;
  }
  let best: SimulatedRoute | null = null;
  for (const x of [l, (l + h) / 2n, h]) {
    const r = f(x);
    if (better(r, best)) best = r;
  }
  return best;
}

/** Liquidity cap for the first hop, in start-token units: V2 reserve in, V3 in-range virtual reserve. */
export function liquidityCap(state: PoolState, tokenIn: string): bigint {
  const in0 = state.pool.token0.toLowerCase() === tokenIn.toLowerCase();
  if (state.kind === "V2") return in0 ? state.reserve0 : state.reserve1;
  const { liquidity, sqrtPriceX96 } = state.v3;
  return in0 ? (liquidity << 96n) / sqrtPriceX96 : (liquidity * sqrtPriceX96) >> 96n;
}

export function sizeRoute(
  cycle: Cycle,
  states: StateLookup,
  adapters: AdapterLookup,
  bounds: { min: bigint; max: bigint },
): SizedRoute | null {
  const first = states.get(cycle.edges[0]!.pool.address.toLowerCase());
  if (!first) return null;
  const hi = [bounds.max, liquidityCap(first, cycle.startToken)].reduce((a, b) => (a < b ? a : b));
  const lo = bounds.min;
  if (hi <= lo) return null;
  const f = (x: bigint) => grossAt(cycle, x, states, adapters);

  if (cycle.edges.length === 2) {
    const sa = states.get(cycle.edges[0]!.pool.address.toLowerCase());
    const sb = states.get(cycle.edges[1]!.pool.address.toLowerCase());
    if (sa && sb && sa.kind === "V2" && sb.kind === "V2") {
      const x = optimalTwoV2(sa, sb, cycle.startToken);
      if (x === null) return null;
      const clamped = x < lo ? lo : x > hi ? hi : x;
      const sim = f(clamped);
      return sim ? { sim, grossProfit: sim.amountOut - sim.amountIn, method: "closed-form" } : null;
    }
  }
  const sim = ternaryMax(f, lo, hi);
  return sim ? { sim, grossProfit: sim.amountOut - sim.amountIn, method: "ternary" } : null;
}
