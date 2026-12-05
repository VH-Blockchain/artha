import { describe, expect, it } from "vitest";
import { isRetryable, type RequestFn, RpcPool, RpcPoolError } from "./rpc-pool";

/** Scripted fake endpoints + a manual clock: deterministic failover tests, no network. */
function harness(behaviour: Record<string, (method: string, params: unknown) => unknown>, extra = {}) {
  let clock = 0;
  const calls: string[] = [];
  const factory =
    (url: string): RequestFn =>
    async ({ method, params }) => {
      calls.push(`${url}:${method}`);
      const r = behaviour[url]!(method, params);
      if (r instanceof Error) throw r;
      return r;
    };
  const pool = new RpcPool({
    chainId: 1,
    endpoints: Object.keys(behaviour),
    transportFactory: factory,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    random: () => 0.5,
    ...extra,
  });
  return { pool, calls, advance: (ms: number) => (clock += ms) };
}

const timeout = () => Object.assign(new Error("The request took too long to respond."), { name: "TimeoutError" });
const reverted = () => Object.assign(new Error("execution reverted: STF"), { code: 3 });
const hex = (n: number) => `0x${n.toString(16)}`;

describe("RpcPool failover", () => {
  it("prefers priority order and fails over on errors and timeouts", async () => {
    const { pool, calls } = harness({
      "https://a": () => timeout(),
      "https://b": () => new Error("HTTP request failed. Status: 503"),
      "https://c": () => "0x1",
    });
    expect(await pool.request({ method: "eth_chainId" })).toBe("0x1");
    expect(calls).toEqual(["https://a:eth_chainId", "https://b:eth_chainId", "https://c:eth_chainId"]);
  });

  it("does not retry deterministic errors (reverts) on other endpoints", async () => {
    const { pool, calls } = harness({ "https://a": () => reverted(), "https://b": () => "0x" });
    await expect(pool.request({ method: "eth_call", params: [{}, "latest"] })).rejects.toThrow(/execution reverted/);
    expect(calls).toHaveLength(1);
    expect(isRetryable(reverted())).toBe(false);
    expect(isRetryable(timeout())).toBe(true);
    // A provider policy refusal nested inside viem's wrapper (publicnode: getLogs without address).
    const refused = Object.assign(new Error("RPC Request failed."), {
      cause: Object.assign(new Error("Please specify an address in your request"), { code: -32701 }),
    });
    expect(isRetryable(refused)).toBe(false);
    expect(isRetryable(Object.assign(new Error("HTTP 503"), { cause: new Error("bad gateway") }))).toBe(true);
  });

  it("benches an endpoint after repeated failures, then lets it back after the cool-down", async () => {
    let aUp = false;
    const { pool, calls, advance } = harness(
      { "https://a": () => (aUp ? "0xa" : timeout()), "https://b": () => "0xb" },
      { failureThreshold: 2, cooldownMs: 10_000 },
    );
    await pool.request({ method: "eth_chainId" });
    await pool.request({ method: "eth_chainId" });
    expect(pool.stats()[0]!.benchedUntil).not.toBeNull();
    calls.length = 0;
    await pool.request({ method: "eth_chainId" });
    expect(calls).toEqual(["https://b:eth_chainId"]); // a skipped while benched
    aUp = true;
    advance(10_001);
    expect(await pool.request({ method: "eth_chainId" })).toBe("0xa");
  });

  it("half-open: when every endpoint is benched, probes the soonest one instead of failing for the cool-down", async () => {
    let up = false;
    const { pool } = harness(
      { "https://only": () => (up ? "0x1" : timeout()) },
      { failureThreshold: 2, cooldownMs: 30_000, maxAttempts: 1 },
    );
    await pool.request({ method: "eth_chainId" }).catch(() => undefined);
    await pool.request({ method: "eth_chainId" }).catch(() => undefined);
    expect(pool.stats()[0]!.benchedUntil).not.toBeNull(); // benched after 2 failures
    up = true; // the RPC is back well before the 30 s cool-down ends
    expect(await pool.request({ method: "eth_chainId" })).toBe("0x1");
    expect(pool.stats()[0]!.benchedUntil).toBeNull(); // the successful probe un-benched it
  });

  it("reports every attempt when all endpoints fail", async () => {
    const { pool } = harness({ "https://a": () => timeout(), "https://b": () => timeout() }, { maxAttempts: 4 });
    const err = await pool.request({ method: "eth_chainId" }).catch((e: unknown) => e);
    if (!(err instanceof RpcPoolError)) throw new Error("expected RpcPoolError");
    expect(err.attempts).toHaveLength(4);
  });

  it("redacts keys from error messages", async () => {
    const { pool } = harness({ "https://rpc.example/v2/SECRETKEY": () => timeout() }, { maxAttempts: 1 });
    const err = await pool.request({ method: "eth_chainId" }).catch((e: unknown) => e);
    if (!(err instanceof Error)) throw new Error("expected an error");
    expect(err.message).not.toContain("SECRETKEY");
  });
});

describe("RpcPool consistency guard (P2.2)", () => {
  it("skips an endpoint lagging more than maxLagBlocks behind the best head", async () => {
    const { pool, calls } = harness(
      {
        "https://slow": (m) => (m === "eth_blockNumber" ? hex(90) : "slow"),
        "https://fast": (m) => (m === "eth_blockNumber" ? hex(100) : "fast"),
      },
      { maxLagBlocks: 3 },
    );
    expect(await pool.refreshHeads()).toBe(100n);
    calls.length = 0;
    expect(await pool.request({ method: "eth_chainId" })).toBe("fast");
    expect(calls).toEqual(["https://fast:eth_chainId"]);
  });

  it("never sends a read pinned at block N to an endpoint whose head is below N", async () => {
    const { pool, calls } = harness(
      {
        "https://a": (m) => (m === "eth_blockNumber" ? hex(99) : "a"),
        "https://b": (m) => (m === "eth_blockNumber" ? hex(100) : "b"),
      },
      { maxLagBlocks: 5 },
    );
    await pool.refreshHeads();
    calls.length = 0;
    expect(await pool.request({ method: "eth_call", params: [{}, hex(100)] })).toBe("b");
    expect(calls).toEqual(["https://b:eth_call"]);
  });

  it("pinned clients rewrite 'latest' to the pinned block", async () => {
    const seen: unknown[] = [];
    const { pool } = harness({
      "https://a": (m, p) => {
        if (m === "eth_blockNumber") return hex(500);
        seen.push(p);
        return "0x0000000000000000000000000000000000000000000000000000000000000001";
      },
    });
    const { blockNumber, client } = await pool.pin(2n);
    expect(blockNumber).toBe(498n);
    await client.call({ to: "0x0000000000000000000000000000000000000001", data: "0x" });
    const params = seen[0];
    expect(Array.isArray(params) ? params[1] : undefined).toBe(hex(498));
  });
});

describe("RpcPool rate limiting", () => {
  it("spills over to the next endpoint when the first bucket is empty, then waits when all are", async () => {
    const calls: string[] = [];
    // rps 1, burst 1 per endpoint
    const limited = new RpcPool({
      chainId: 1,
      endpoints: [
        { url: "https://a", rps: 1, burst: 1 },
        { url: "https://b", rps: 1, burst: 1 },
      ],
      transportFactory: (url) => async () => {
        calls.push(url);
        return url;
      },
      now: () => 0,
      sleep: async () => undefined,
    });
    expect(await limited.request({ method: "x" })).toBe("https://a");
    expect(await limited.request({ method: "x" })).toBe("https://b");
    // Both empty and the clock never advances: the pool gives up instead of spinning forever.
    await expect(limited.request({ method: "x" })).rejects.toThrow(RpcPoolError);
  });
});
