import { createPublicClient, custom, http, type PublicClient } from "viem";
import { redactUrl } from "@arb/config";

/**
 * RpcPool (P2.1, P2.2): several endpoints for one chain behind a single EIP-1193 transport.
 *
 * - priority + health: endpoints are tried in priority order; an endpoint with consecutive failures
 *   is benched for a cool-down (circuit breaker); latency is tracked as an integer EWMA.
 * - failover: transport errors, timeouts, HTTP 429/5xx and provider rate-limit codes move on to the
 *   next endpoint. Deterministic errors (execution reverted, invalid params) are thrown at once:
 *   another endpoint would give the same answer.
 * - rate limit: a token bucket per endpoint; a saturated endpoint is skipped, not hammered.
 * - retries: up to `maxAttempts` endpoint attempts with exponential backoff + full jitter.
 * - consistency guard: the pool knows every endpoint's head. An endpoint more than `maxLagBlocks`
 *   behind the best head is skipped, and a read pinned to block N never goes to an endpoint whose
 *   head is below N. `pinned(blockNumber)` gives a client whose "latest" reads all use block N.
 */

export interface RpcEndpointConfig {
  url: string;
  /** Lower = preferred. Defaults to list order. */
  priority?: number;
  /** Sustained requests per second (token refill rate). Default 25. */
  rps?: number;
  /** Bucket size (burst). Default 2 × rps. */
  burst?: number;
}

export type RequestFn = (args: { method: string; params?: unknown }) => Promise<unknown>;

export interface RpcPoolOptions {
  chainId: number;
  endpoints: Array<string | RpcEndpointConfig>;
  /** Total endpoint attempts per request. Default: max(3, endpoints). */
  maxAttempts?: number;
  timeoutMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Skip endpoints this many blocks behind the best known head. Default 3. */
  maxLagBlocks?: number;
  /** Consecutive failures before an endpoint is benched. Default 3. */
  failureThreshold?: number;
  cooldownMs?: number;
  // Injection points for tests.
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  transportFactory?: (url: string, timeoutMs: number) => RequestFn;
}

export interface EndpointStats {
  url: string; // redacted
  priority: number;
  head: bigint | null;
  latencyMs: number | null;
  consecutiveFailures: number;
  benchedUntil: number | null;
  requests: number;
  failures: number;
}

export class RpcPoolError extends Error {
  constructor(
    message: string,
    readonly attempts: Array<{ url: string; error: string }>,
  ) {
    super(message);
    this.name = "RpcPoolError";
  }
}

class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(
    private readonly rate: number,
    private readonly capacity: number,
    private readonly now: () => number,
  ) {
    this.tokens = capacity;
    this.last = now();
  }
  private refill(): void {
    const t = this.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((t - this.last) * this.rate) / 1000); // float-ok: request-rate accounting, not money
    this.last = t;
  }
  tryTake(): boolean {
    this.refill();
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
  /** ms until one token is available. */
  waitMs(): number {
    this.refill();
    return this.tokens >= 1 ? 0 : Math.ceil(((1 - this.tokens) * 1000) / this.rate); // float-ok: scheduling delay
  }
}

interface Endpoint {
  url: string;
  priority: number;
  request: RequestFn;
  bucket: TokenBucket;
  head: bigint | null;
  latencyMs: number | null;
  consecutiveFailures: number;
  benchedUntil: number;
  requests: number;
  failures: number;
}

/** Methods whose last parameter is a block tag/number (state reads). */
const BLOCK_PARAM_INDEX: Record<string, number> = {
  eth_call: 1,
  eth_getBalance: 1,
  eth_getCode: 1,
  eth_getTransactionCount: 1,
  eth_getStorageAt: 2,
  eth_estimateGas: 1,
};

const HEX_RE = /^0x[0-9a-fA-F]+$/;

/**
 * JSON-RPC error codes meaning "this request is wrong" (or refused by the provider's policy), not
 * "this endpoint is broken". -32701: publicnode rejects request shapes (e.g. eth_getLogs without
 * an address), and the caller adapts instead of failing over.
 */
const DETERMINISTIC_CODES = new Set([3, -32602, -32601, -32600, -32701]);

export function isRetryable(err: unknown): boolean {
  if (!(err instanceof Error)) return true;
  // viem nests the JSON-RPC error (code, details) a few causes deep: inspect the whole chain.
  let cur: unknown = err;
  for (let depth = 0; depth < 6 && cur instanceof Error; depth++) {
    const e = cur as Error & { code?: number; details?: string; shortMessage?: string; cause?: unknown };
    const text = `${e.shortMessage ?? ""} ${e.details ?? ""} ${e.message}`.toLowerCase();
    if (text.includes("execution reverted") || text.includes("revert")) return false;
    if (typeof e.code === "number" && DETERMINISTIC_CODES.has(e.code)) return false;
    cur = e.cause;
  }
  return true; // network, timeout, 429/5xx, -32005 limit exceeded, -32603 internal, unknown
}

function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const e = err as Error & { shortMessage?: string };
  return (e.shortMessage ?? e.message).split("\n")[0] ?? "error";
}

export class RpcPool {
  readonly chainId: number;
  private readonly endpoints: Endpoint[];
  private readonly o: Required<Omit<RpcPoolOptions, "endpoints" | "chainId" | "transportFactory" | "maxAttempts">> & {
    maxAttempts: number;
  };

  constructor(opts: RpcPoolOptions) {
    if (opts.endpoints.length === 0) throw new Error(`RpcPool(${opts.chainId}): no endpoints configured`);
    this.chainId = opts.chainId;
    const now = opts.now ?? (() => Date.now());
    const timeoutMs = opts.timeoutMs ?? 8_000;
    const factory =
      opts.transportFactory ??
      ((url: string, t: number): RequestFn => {
        const transport = http(url, { timeout: t, retryCount: 0 })({ retryCount: 0 });
        return (args) => transport.request(args);
      });
    this.endpoints = opts.endpoints.map((e, i) => {
      const cfg = typeof e === "string" ? { url: e } : e;
      const rps = cfg.rps ?? 25;
      return {
        url: cfg.url,
        priority: cfg.priority ?? i,
        request: factory(cfg.url, timeoutMs),
        bucket: new TokenBucket(rps, cfg.burst ?? rps * 2, now),
        head: null,
        latencyMs: null,
        consecutiveFailures: 0,
        benchedUntil: 0,
        requests: 0,
        failures: 0,
      };
    });
    this.o = {
      maxAttempts: opts.maxAttempts ?? Math.max(3, this.endpoints.length),
      timeoutMs,
      baseDelayMs: opts.baseDelayMs ?? 200,
      maxDelayMs: opts.maxDelayMs ?? 4_000,
      maxLagBlocks: opts.maxLagBlocks ?? 3,
      failureThreshold: opts.failureThreshold ?? 3,
      cooldownMs: opts.cooldownMs ?? 30_000,
      now,
      sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      random: opts.random ?? Math.random,
    };
  }

  /** Highest head reported by any endpoint. */
  get bestHead(): bigint | null {
    let best: bigint | null = null;
    for (const e of this.endpoints) if (e.head !== null && (best === null || e.head > best)) best = e.head;
    return best;
  }

  stats(): EndpointStats[] {
    return this.endpoints.map((e) => ({
      url: redactUrl(e.url),
      priority: e.priority,
      head: e.head,
      latencyMs: e.latencyMs,
      consecutiveFailures: e.consecutiveFailures,
      benchedUntil: e.benchedUntil > this.o.now() ? e.benchedUntil : null,
      requests: e.requests,
      failures: e.failures,
    }));
  }

  /** Endpoints usable for a read at `minBlock`, best first. */
  private candidates(minBlock: bigint | null): Endpoint[] {
    const now = this.o.now();
    const best = this.bestHead;
    const fresh = (e: Endpoint) => {
      if (best !== null && e.head !== null && best - e.head > BigInt(this.o.maxLagBlocks)) return false;
      if (minBlock !== null && e.head !== null && e.head < minBlock) return false;
      return true;
    };
    const usable = this.endpoints.filter((e) => e.benchedUntil <= now && fresh(e));
    if (usable.length === 0) {
      // Half-open (P7.6): when every endpoint is benched, probe the one whose bench ends soonest instead of
      // failing for the whole cool-down. A single-provider chain would otherwise stay blind for cooldownMs
      // after the RPC is back. A success un-benches it (record).
      const benched = this.endpoints.filter((e) => e.benchedUntil > now && fresh(e));
      return benched.toSorted((a, b) => a.benchedUntil - b.benchedUntil).slice(0, 1);
    }
    // Priority first; among equals, the faster endpoint.
    return usable.toSorted((a, b) => a.priority - b.priority || (a.latencyMs ?? 0) - (b.latencyMs ?? 0));
  }

  private backoff(attempt: number): number {
    const cap = Math.min(this.o.maxDelayMs, this.o.baseDelayMs * 2 ** attempt);
    return Math.floor(this.o.random() * cap); // float-ok: full-jitter backoff delay
  }

  private record(e: Endpoint, ok: boolean, ms: number): void {
    e.requests++;
    if (ok) {
      e.consecutiveFailures = 0;
      e.benchedUntil = 0; // a half-open probe succeeded: back in rotation
      e.latencyMs = e.latencyMs === null ? ms : Math.round(e.latencyMs * 0.8 + ms * 0.2); // float-ok: latency EWMA
      return;
    }
    e.failures++;
    e.consecutiveFailures++;
    if (e.consecutiveFailures >= this.o.failureThreshold) e.benchedUntil = this.o.now() + this.o.cooldownMs;
  }

  private observeHead(e: Endpoint, head: bigint): void {
    if (e.head === null || head > e.head) e.head = head;
  }

  /** EIP-1193 request with failover. `minBlock` is inferred from the block parameter if omitted. */
  async request(args: { method: string; params?: unknown }, opts: { minBlock?: bigint } = {}): Promise<unknown> {
    const minBlock = opts.minBlock ?? blockParam(args.method, args.params);
    const attempts: Array<{ url: string; error: string }> = [];
    for (let attempt = 0; attempt < this.o.maxAttempts; attempt++) {
      const list = this.candidates(minBlock);
      if (list.length === 0) {
        throw new RpcPoolError(
          `chain ${this.chainId}: no healthy endpoint${minBlock === null ? "" : ` at block ${minBlock}`} (${attempts.length} attempts)`,
          attempts,
        );
      }
      // Rotate past endpoints already tried in this request, then take the first with a free token.
      const tried = new Set(attempts.map((a) => a.url));
      const ordered = [
        ...list.filter((e) => !tried.has(redactUrl(e.url))),
        ...list.filter((e) => tried.has(redactUrl(e.url))),
      ];
      let ep = ordered.find((e) => e.bucket.tryTake());
      if (!ep) {
        // Every candidate is rate-limited: wait for the soonest token rather than fail.
        const first = ordered.reduce((a, b) => (a.bucket.waitMs() <= b.bucket.waitMs() ? a : b));
        // oxlint-disable-next-line no-await-in-loop -- waiting is the point
        await this.o.sleep(first.bucket.waitMs());
        if (!first.bucket.tryTake()) continue;
        ep = first;
      }
      const t0 = this.o.now();
      try {
        // oxlint-disable-next-line no-await-in-loop -- attempts are sequential by design (failover)
        const result = await ep.request(args);
        this.record(ep, true, this.o.now() - t0);
        if (args.method === "eth_blockNumber" && typeof result === "string" && HEX_RE.test(result)) {
          this.observeHead(ep, BigInt(result));
        }
        return result;
      } catch (err) {
        if (!isRetryable(err)) {
          this.record(ep, true, this.o.now() - t0); // the endpoint answered; the request was bad
          throw err;
        }
        this.record(ep, false, this.o.now() - t0);
        attempts.push({ url: redactUrl(ep.url), error: errorText(err) });
        // oxlint-disable-next-line no-await-in-loop -- backoff between attempts
        if (attempt + 1 < this.o.maxAttempts) await this.o.sleep(this.backoff(attempt));
      }
    }
    throw new RpcPoolError(
      `chain ${this.chainId}: all ${attempts.length} attempts failed: ${attempts.map((a) => `${a.url} → ${a.error}`).join("; ")}`,
      attempts,
    );
  }

  /** Polls eth_blockNumber on every endpoint (for the lag guard). Failures count against health. */
  async refreshHeads(): Promise<bigint | null> {
    await Promise.all(
      this.endpoints.map(async (e) => {
        const t0 = this.o.now();
        try {
          const r = await e.request({ method: "eth_blockNumber" });
          this.record(e, true, this.o.now() - t0);
          if (typeof r === "string" && HEX_RE.test(r)) this.observeHead(e, BigInt(r));
        } catch {
          this.record(e, false, this.o.now() - t0);
        }
      }),
    );
    return this.bestHead;
  }

  /** viem PublicClient over the pool (reads at "latest" unless a block is passed). */
  client(): PublicClient {
    return createPublicClient({ transport: custom({ request: (a) => this.request(a) }, { retryCount: 0 }) });
  }

  /**
   * Starts one evaluation cycle: refreshes heads and returns the block every read of this cycle must
   * use, plus a client that pins "latest"/missing block tags to it (P2.2). Pins to the best head minus
   * `confirmations` so lagging-by-one endpoints can still serve.
   */
  async pin(confirmations = 0n): Promise<{ blockNumber: bigint; client: PublicClient }> {
    const head = await this.refreshHeads();
    if (head === null) throw new RpcPoolError(`chain ${this.chainId}: no endpoint returned a block number`, []);
    const blockNumber = head - confirmations;
    return { blockNumber, client: this.pinned(blockNumber) };
  }

  pinned(blockNumber: bigint): PublicClient {
    const tag = `0x${blockNumber.toString(16)}`;
    return createPublicClient({
      transport: custom(
        {
          request: (a: { method: string; params?: unknown }) =>
            this.request({ method: a.method, params: pinParams(a.method, a.params, tag) }, { minBlock: blockNumber }),
        },
        { retryCount: 0 },
      ),
    });
  }
}

/** The block a state read targets, if it names a concrete one. */
function blockParam(method: string, params: unknown): bigint | null {
  const i = BLOCK_PARAM_INDEX[method];
  if (i === undefined || !Array.isArray(params)) return null;
  const p: unknown = params[i];
  if (typeof p === "string" && HEX_RE.test(p)) return BigInt(p);
  if (
    p &&
    typeof p === "object" &&
    "blockNumber" in p &&
    typeof p.blockNumber === "string" &&
    HEX_RE.test(p.blockNumber)
  ) {
    return BigInt(p.blockNumber);
  }
  return null;
}

/** Replace a missing / "latest" / "pending" block tag with the pinned block. */
function pinParams(method: string, params: unknown, tag: string): unknown {
  const i = BLOCK_PARAM_INDEX[method];
  if (i === undefined || !Array.isArray(params)) return params;
  const p: unknown = params[i];
  if (p === undefined || p === "latest" || p === "pending" || p === "safe" || p === "finalized") {
    const next = [...params];
    next[i] = tag;
    return next;
  }
  return params;
}
