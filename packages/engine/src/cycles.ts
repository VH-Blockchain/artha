import type { Address } from "viem";
import type { Edge, TokenGraph } from "./graph";

/**
 * Route discovery (P3.3–P3.5). A cycle starts and ends at a base token, uses each pool at most
 * once and visits no intermediate token twice.
 *
 *  - 2 hops: the "simple" two-pool arbitrage (P3.3), i.e. buy on one pool and sell on another.
 *  - 3–4 hops: triangular / multi-hop (P3.4).
 *
 * CycleIndex enumerates cycles structurally once per pool set and indexes them by pool. Per block,
 * only cycles touching changed pools are re-scored (P3.5). findCycles is the weight-pruned DFS used
 * when the index would be too large.
 */
export type OpportunityKind = "SIMPLE" | "TRIANGULAR" | "MULTI_HOP";

export interface Cycle {
  /** Rotation-invariant identity: same pools, same direction ⇒ same key (dedupe, P3.13). */
  key: string;
  startToken: Address;
  edges: Edge[];
  kind: OpportunityKind;
}

export interface Candidate {
  cycle: Cycle;
  /** Σ edge weights (float, ranking only, ADR-012). Negative = marginally profitable. */
  logWeight: number;
}

export function kindOf(hops: number): OpportunityKind {
  return hops === 2 ? "SIMPLE" : hops === 3 ? "TRIANGULAR" : "MULTI_HOP";
}

/** Directed pool sequence, rotated so the smallest element comes first. */
export function cycleKey(edges: readonly Edge[]): string {
  const parts = edges.map((e) => `${e.pool.address.toLowerCase()}:${e.from}`);
  let best = 0;
  for (let i = 1; i < parts.length; i++) if (parts[i]! < parts[best]!) best = i;
  return [...parts.slice(best), ...parts.slice(0, best)].join(">");
}

function makeCycle(edges: Edge[]): Cycle {
  return { key: cycleKey(edges), startToken: edges[0]!.tokenIn, edges, kind: kindOf(edges.length) };
}

export function cycleWeight(c: Cycle): number {
  let w = 0;
  for (const e of c.edges) w += e.weight;
  return w;
}

/** ln(1 + bps/10000): the Σw a cycle must beat. */
export function thresholdLog(bps: number): number {
  return Math.log1p(bps / 10_000); // float-ok: stage-1 threshold
}

/** DFS over simple cycles from `start`; `visit` returns false to stop the whole walk. */
function walk(
  graph: TokenGraph,
  start: string,
  maxDepth: number,
  visit: (path: Edge[]) => boolean,
  prune?: (path: Edge[], cum: number) => boolean,
): boolean {
  const path: Edge[] = [];
  const tokens = new Set<string>([start]);
  const pools = new Set<string>();
  const rec = (at: string, cum: number): boolean => {
    for (const e of graph.out.get(at) ?? []) {
      const pool = e.pool.address.toLowerCase();
      if (pools.has(pool)) continue;
      const closes = e.to === start;
      if (!closes && (tokens.has(e.to) || path.length + 1 >= maxDepth)) continue;
      const next = cum + e.weight;
      path.push(e);
      if (closes) {
        if (path.length >= 2 && !visit([...path])) return false;
      } else if (!prune || !prune(path, next)) {
        tokens.add(e.to);
        pools.add(pool);
        const go = rec(e.to, next);
        tokens.delete(e.to);
        pools.delete(pool);
        if (!go) {
          path.pop();
          return false;
        }
      }
      path.pop();
    }
    return true;
  };
  return rec(start, 0);
}

export class CycleIndex {
  readonly cycles: Cycle[] = [];
  /** pool (lowercase) → cycles using it. */
  private readonly byPool = new Map<string, Cycle[]>();
  /** True when enumeration stopped at maxCycles: callers must fall back to findCycles. */
  readonly truncated: boolean;

  constructor(graph: TokenGraph, baseTokens: readonly Address[], maxDepth: number, maxCycles: number) {
    const seen = new Set<string>();
    let truncated = false;
    // Base tokens in priority order: a cycle reachable from two bases is kept from the first.
    for (const base of baseTokens) {
      const start = base.toLowerCase();
      if (!graph.out.has(start)) continue;
      const complete = walk(graph, start, maxDepth, (path) => {
        const c = makeCycle(path);
        if (seen.has(c.key)) return true;
        seen.add(c.key);
        this.cycles.push(c);
        for (const e of path) {
          const k = e.pool.address.toLowerCase();
          const list = this.byPool.get(k);
          if (list) list.push(c);
          else this.byPool.set(k, [c]);
        }
        return this.cycles.length < maxCycles;
      });
      if (!complete) {
        truncated = true;
        break;
      }
    }
    this.truncated = truncated;
  }

  /** Cycles through any of the given pools (all cycles when `changed` is undefined). */
  affected(changed?: Iterable<string>): Cycle[] {
    if (!changed) return this.cycles;
    const out = new Set<Cycle>();
    for (const p of changed) for (const c of this.byPool.get(p.toLowerCase()) ?? []) out.add(c);
    return [...out];
  }

  /** Stage 1 over the affected cycles: Σw < −ln(1+threshold), best first, at most `limit`. */
  candidates(opts: { changed?: Iterable<string>; thresholdBps: number; limit: number }): Candidate[] {
    const bar = -thresholdLog(opts.thresholdBps);
    const out: Candidate[] = [];
    for (const cycle of this.affected(opts.changed)) {
      const logWeight = cycleWeight(cycle);
      if (logWeight < bar) out.push({ cycle, logWeight });
    }
    return out.toSorted((a, b) => a.logWeight - b.logWeight).slice(0, opts.limit);
  }
}

/**
 * Weight-pruned DFS (P3.4): a partial path is dropped when even the cheapest possible remaining
 * edges could not bring Σw below the bar. Used when the structural index would be too large.
 */
export function findCycles(
  graph: TokenGraph,
  opts: { baseTokens: readonly Address[]; maxDepth: number; thresholdBps: number; limit: number },
): Candidate[] {
  const bar = -thresholdLog(opts.thresholdBps);
  const minW = Math.min(0, graph.minWeight());
  const found = new Map<string, Candidate>();
  for (const base of opts.baseTokens) {
    const start = base.toLowerCase();
    if (!graph.out.has(start)) continue;
    walk(
      graph,
      start,
      opts.maxDepth,
      (path) => {
        const c = makeCycle(path);
        const w = cycleWeight(c);
        if (w < bar && !found.has(c.key)) found.set(c.key, { cycle: c, logWeight: w });
        return true;
      },
      (path, cum) => cum + minW * (opts.maxDepth - path.length) >= bar,
    );
  }
  return [...found.values()].toSorted((a, b) => a.logWeight - b.logWeight).slice(0, opts.limit);
}
