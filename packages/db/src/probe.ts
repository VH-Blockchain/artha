import { Redis } from "ioredis";
import { Client } from "pg";

export interface ProbeResult {
  ok: boolean;
  latencyMs: number;
  error?: string;
}

const elapsed = (t0: number) => Math.round(performance.now() - t0); // float-ok: latency metric, not money

/** Connects, runs SELECT 1, disconnects. Never throws. */
export async function probePostgres(url: string | undefined, timeoutMs = 2_000): Promise<ProbeResult> {
  const t0 = performance.now();
  if (!url) return { ok: false, latencyMs: 0, error: "DATABASE_URL not set" };
  const client = new Client({ connectionString: url, connectionTimeoutMillis: timeoutMs, query_timeout: timeoutMs });
  try {
    await client.connect();
    await client.query("SELECT 1");
    return { ok: true, latencyMs: elapsed(t0) };
  } catch (err) {
    return { ok: false, latencyMs: elapsed(t0), error: errorMessage(err) };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** PING on a short-lived connection. Never throws. */
export async function probeRedis(url: string, timeoutMs = 2_000): Promise<ProbeResult> {
  const t0 = performance.now();
  const redis = new Redis(url, {
    lazyConnect: true,
    connectTimeout: timeoutMs,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  redis.on("error", () => undefined); // reported via the promise below
  try {
    await redis.connect();
    const pong = await redis.ping();
    return pong === "PONG"
      ? { ok: true, latencyMs: elapsed(t0) }
      : { ok: false, latencyMs: elapsed(t0), error: `unexpected reply ${String(pong)}` };
  } catch (err) {
    return { ok: false, latencyMs: elapsed(t0), error: errorMessage(err) };
  } finally {
    redis.disconnect();
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof AggregateError && err.errors.length) return errorMessage(err.errors[0]);
  if (err instanceof Error) return err.message || err.name;
  return String(err);
}
