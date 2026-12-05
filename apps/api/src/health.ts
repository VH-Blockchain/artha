import { probeRpc, type RpcProbeResult } from "@arb/chain";
import { networks, rpcUrlsFor, type Env } from "@arb/config";
import { probePostgres, probeRedis, WORKER_HEARTBEAT_KEY, type ProbeResult, type WorkerHeartbeat } from "@arb/db";
import { Redis } from "ioredis";

export interface HealthReport {
  status: "ok" | "degraded";
  appEnv: Env["APP_ENV"];
  demoMode: boolean;
  time: string;
  uptimeSec: number;
  checks: {
    postgres: ProbeResult;
    redis: ProbeResult;
    worker: { ok: boolean; lastBeatAt?: string; pid?: number; error?: string };
    rpc: Array<RpcProbeResult & { chainId: number; network: string }>;
  };
}

/** Injectable so tests can stub I/O. */
export interface HealthDeps {
  probePostgres: (url: string | undefined) => Promise<ProbeResult>;
  probeRedis: (url: string) => Promise<ProbeResult>;
  readHeartbeat: (redisUrl: string) => Promise<string | null>;
  probeRpc: (url: string, expectedChainId?: number) => Promise<RpcProbeResult>;
}

export const defaultHealthDeps: HealthDeps = {
  probePostgres,
  probeRedis,
  probeRpc,
  async readHeartbeat(redisUrl) {
    const r = new Redis(redisUrl, {
      lazyConnect: true,
      connectTimeout: 1_500,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    });
    r.on("error", () => undefined);
    try {
      await r.connect();
      return await r.get(WORKER_HEARTBEAT_KEY);
    } catch {
      return null;
    } finally {
      r.disconnect();
    }
  },
};

function isHeartbeat(v: unknown): v is WorkerHeartbeat {
  return (
    typeof v === "object" &&
    v !== null &&
    "pid" in v &&
    typeof v.pid === "number" &&
    "beatAt" in v &&
    typeof v.beatAt === "string" &&
    "startedAt" in v &&
    typeof v.startedAt === "string" &&
    "queues" in v &&
    Array.isArray(v.queues)
  );
}

/** One endpoint per configured chain (first URL = primary), plus the local anvil node if set. */
function rpcTargets(env: Env, source: NodeJS.ProcessEnv): Array<{ chainId: number; network: string; url: string }> {
  const targets: Array<{ chainId: number; network: string; url: string }> = [];
  // Every chain with RPC_URLS_<chainId> (local fixture chains included), plus LOCAL_RPC_URL for 31337.
  for (const n of networks.values()) {
    const primary = rpcUrlsFor(n.chainId, source)[0];
    if (primary) targets.push({ chainId: n.chainId, network: n.name, url: primary });
  }
  if (env.LOCAL_RPC_URL && !targets.some((t) => t.chainId === 31337)) {
    targets.push({ chainId: 31337, network: "Local (anvil)", url: env.LOCAL_RPC_URL });
  }
  return targets;
}

export async function checkHealth(
  env: Env,
  deps: HealthDeps,
  startedAt: number,
  source: NodeJS.ProcessEnv = process.env,
): Promise<HealthReport> {
  const targets = rpcTargets(env, source);
  const [postgres, redis, beat, rpc] = await Promise.all([
    deps.probePostgres(env.DATABASE_URL),
    deps.probeRedis(env.REDIS_URL),
    deps.readHeartbeat(env.REDIS_URL),
    Promise.all(
      targets.map(async (t) =>
        Object.assign(await deps.probeRpc(t.url, t.chainId), { chainId: t.chainId, network: t.network }),
      ),
    ),
  ]);

  let worker: HealthReport["checks"]["worker"] = { ok: false, error: "no heartbeat (is the worker running?)" };
  if (beat) {
    try {
      const hb: unknown = JSON.parse(beat);
      worker = isHeartbeat(hb)
        ? { ok: true, lastBeatAt: hb.beatAt, pid: hb.pid }
        : { ok: false, error: "malformed heartbeat" };
    } catch {
      worker = { ok: false, error: "malformed heartbeat" };
    }
  }

  // RPC is informational in Phase 1 (chains are optional locally); data stores + worker are required.
  const status = postgres.ok && redis.ok && worker.ok ? "ok" : "degraded";
  return {
    status,
    appEnv: env.APP_ENV,
    demoMode: env.DEMO_MODE,
    time: new Date().toISOString(),
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000), // float-ok: uptime, not money
    checks: { postgres, redis, worker, rpc },
  };
}
