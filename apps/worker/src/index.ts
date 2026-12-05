import { loadEnv } from "@arb/config";
import { createDb, type Db, expireOpportunities } from "@arb/db";
import { Redis } from "ioredis";
import pino from "pino";
import { engineConfig } from "@arb/engine";
import {
  chainResolverFromEnv,
  NonceManager,
  operatorSignerFromEnv,
  RiskManagementService,
  runExecution,
  trackChain,
  type ExecutionJob,
  privateRelayRequired,
} from "@arb/execution";
import { actualSpendSince } from "@arb/db";
import { enabledChains, poolIndexerDeps, priceMonitorDeps } from "./chains";
import { engineIO } from "./engine-io";
import { EngineRunner } from "./jobs/engine-run";
import { startHeartbeat } from "./heartbeat";
import { runPoolIndexer } from "./jobs/pool-indexer";
import { runPriceMonitor } from "./jobs/price-monitor";
import { type QueueHandle, QueueName, startQueue } from "./queues";

const env = loadEnv();
const log = pino({
  level: env.LOG_LEVEL,
  ...(env.NODE_ENV === "development"
    ? { transport: { target: "pino-pretty", options: { translateTime: "HH:MM:ss", ignore: "pid,hostname" } } }
    : {}),
}).child({ svc: "worker" });

// BullMQ needs maxRetriesPerRequest: null on connections used by workers (blocking commands).
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
let lastErr = "";
redis.on("error", (e) => {
  if (e.message !== lastErr) log.error({ err: e.message }, "redis error (retrying)");
  lastErr = e.message;
});
redis.on("ready", () => {
  lastErr = "";
  log.info({ redis: env.REDIS_URL.replace(/\/\/.*@/, "//***@") }, "redis connected");
});

const db: Db | undefined = env.DATABASE_URL ? createDb(env.DATABASE_URL, { max: 4 }) : undefined;
const queues: QueueHandle[] = [];

if (db) {
  queues.push(
    await startQueue(
      QueueName.MAINTENANCE,
      async () => {
        const expired = await expireOpportunities(db);
        if (expired) log.info({ expired }, "opportunities expired");
        return { expired };
      },
      {
        connection: redis,
        everyMs: 30_000,
        onFailed: (job, err) => log.warn({ job: job?.id, err: err.message }, "maintenance job failed"),
      },
    ),
  );
} else {
  log.warn("DATABASE_URL not set: maintenance, pool-indexer and price-monitor queues disabled");
}

// 2E: pool-indexer + price-monitor for every verified chain with RPC_URLS_<chainId> set.
const chains = db ? enabledChains() : [];
if (db && chains.length) {
  const byChain = new Map(chains.map((c) => [c.net.chainId, c]));
  const chainOf = (data: unknown) => {
    const id = typeof data === "object" && data !== null && "chainId" in data ? data.chainId : undefined;
    const ctx = typeof id === "number" ? byChain.get(id) : undefined;
    if (!ctx) throw new Error(`job for unknown or disabled chain ${String(id)}`);
    return ctx;
  };
  // One run per chain at a time: a slow RPC must not stack overlapping runs on the same chain.
  const busy = new Set<string>();
  const exclusive = async <T>(key: string, fn: () => Promise<T>): Promise<T | { busy: true }> => {
    if (busy.has(key)) return { busy: true };
    busy.add(key);
    try {
      return await fn();
    } finally {
      busy.delete(key);
    }
  };
  const indexerDeps = new Map(chains.map((c) => [c.net.chainId, poolIndexerDeps(c, db, redis)]));
  // Engine (P3.15): one runner per chain keeps its graph and cycle index in memory between blocks.
  // maxAgeBlocks ≈ 36 s of blocks, at least 3.
  const runners = new Map(
    chains.map((c) => {
      const maxAgeBlocks = BigInt(Math.max(3, Math.ceil(36_000 / c.net.blockTimeMs))); // float-ok: block count
      return [c.net.chainId, new EngineRunner(engineIO(c, db, redis, engineConfig({ maxAgeBlocks })))];
    }),
  );
  // Assigned once the engine queue exists (its own onFailed handler re-queues through it).
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- placeholder until the queue exists
  let engineRetry: (chainId: number, slot: number) => Promise<unknown> = async () => undefined;
  const engineQueue = await startQueue(
    QueueName.ENGINE,
    async (job) => {
      const ctx = chainOf(job.data);
      const res = await exclusive(`eng:${ctx.net.chainId}`, () => runners.get(ctx.net.chainId)!.run());
      if ("busy" in res || res.mode !== "skip") log.debug({ chain: ctx.net.key, ...res }, "engine run");
      if (!("busy" in res) && res.opportunities > 0) log.info({ chain: ctx.net.key, ...res }, "opportunities found");
      return res;
    },
    {
      connection: redis,
      concurrency: chains.length,
      onFailed: (job, err) => {
        log.warn({ job: job?.id, err: err.message }, "engine run failed");
        // P7.6: retry soon (e.g. Postgres was down). Without it, a detection that failed to persist waits for
        // the next pool change or full refresh. One retry per chain per 2 s window (jobId dedupe).
        const chainId =
          typeof job?.data === "object" && job.data !== null && "chainId" in job.data ? job.data.chainId : null;
        if (typeof chainId === "number") {
          const slot = Math.floor(Date.now() / 2_000); // float-ok: time bucket for the retry job id
          void engineRetry(chainId, slot).catch((e: unknown) =>
            log.warn({ err: String(e) }, "engine retry not queued"),
          );
        }
      },
    },
  );
  queues.push(engineQueue);
  engineRetry = (chainId, slot) =>
    engineQueue.queue.add(
      QueueName.ENGINE,
      { chainId },
      {
        jobId: `engine-retry-${chainId}-${slot}`,
        delay: 2_000,
        attempts: 1,
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 1_000 },
      },
    );
  const monitorDeps = new Map(
    chains.map((c) => [
      c.net.chainId,
      {
        ...priceMonitorDeps(c, db, redis),
        // jobId dedupes: one engine job per (chain, block); per-block work is never retried.
        onRefreshed: async (block: bigint) => {
          await engineQueue.queue.add(
            QueueName.ENGINE,
            { chainId: c.net.chainId },
            {
              jobId: `engine-${c.net.chainId}-${block}`,
              attempts: 1,
              removeOnComplete: { count: 100 },
              removeOnFail: { count: 1_000 },
            },
          );
        },
      },
    ]),
  );

  queues.push(
    await startQueue(
      QueueName.POOL_INDEXER,
      async (job) => {
        const ctx = chainOf(job.data);
        const res = await exclusive(`idx:${ctx.net.chainId}`, () => runPoolIndexer(indexerDeps.get(ctx.net.chainId)!));
        log.info({ chain: ctx.net.key, ...res }, "pool-indexer run");
        return res;
      },
      {
        connection: redis,
        concurrency: chains.length,
        schedules: chains.map((c) => ({
          id: `pool-indexer-${c.net.chainId}`,
          everyMs: 10 * 60_000,
          data: { chainId: c.net.chainId },
        })),
        onFailed: (job, err) => log.warn({ job: job?.id, err: err.message }, "pool-indexer failed"),
      },
    ),
    await startQueue(
      QueueName.PRICE_MONITOR,
      async (job) => {
        const ctx = chainOf(job.data);
        const res = await exclusive(`mon:${ctx.net.chainId}`, () => runPriceMonitor(monitorDeps.get(ctx.net.chainId)!));
        if ("busy" in res || res.mode !== "skip") log.debug({ chain: ctx.net.key, ...res }, "price-monitor run");
        return res;
      },
      {
        connection: redis,
        concurrency: chains.length,
        schedules: chains.map((c) => ({
          id: `price-monitor-${c.net.chainId}`,
          everyMs: Math.max(c.net.blockTimeMs, 1_000),
          data: { chainId: c.net.chainId },
        })),
        // Per-block work: a failed run is simply superseded by the next block, never retried.
        jobOptions: { attempts: 1, removeOnComplete: { count: 100 }, removeOnFail: { count: 1_000, age: 24 * 3600 } },
        onFailed: (job, err) => log.warn({ job: job?.id, err: err.message }, "price-monitor failed"),
      },
    ),
  );
  // First index right away so a fresh install has pools before the first 10-minute tick.
  const indexer = queues.find((q) => q.name === QueueName.POOL_INDEXER)!;
  await Promise.all(chains.map((c) => indexer.queue.add(QueueName.POOL_INDEXER, { chainId: c.net.chainId })));

  // ── 5D: automated execution + tx tracking ──
  const execChains = chainResolverFromEnv();
  const risk = new RiskManagementService(redis, (q) => actualSpendSince(db, q));
  const signer = operatorSignerFromEnv(env);
  if (!signer)
    log.warn("no operator signer (OPERATOR_KEY_SOURCE/OPERATOR_PRIVATE_KEY): automated jobs will be refused");
  else log.info({ operator: signer.address }, "operator signer ready");
  const execDeps = {
    db,
    redis,
    chains: execChains,
    signer,
    nonces: new NonceManager(redis),
    risk,
    requirePrivateRelay: privateRelayRequired(env.APP_ENV, env.ALLOW_PUBLIC_MEMPOOL),
  };
  queues.push(
    await startQueue(
      QueueName.EXECUTION,
      async (job) => {
        const res = await runExecution(execDeps, job.data as ExecutionJob); // oxlint-disable-line typescript/no-unsafe-type-assertion -- produced by the API's Zod-validated route
        log.info({ job: job.id, ...res }, "execution job");
        return res;
      },
      {
        connection: redis,
        concurrency: 2,
        onFailed: (job, err) => log.warn({ job: job?.id, err: err.message }, "execution job failed"),
      },
    ),
  );
  const tracker = await startQueue(
    QueueName.TX_TRACKER,
    async (job) => {
      const ctx = chainOf(job.data);
      const access = execChains(ctx.net.chainId);
      if (!access) return { skipped: true };
      const res = await exclusive(`trk:${ctx.net.chainId}`, () => trackChain({ db, redis, risk }, access));
      if (!("busy" in res) && res.pending > 0) log.info({ chain: ctx.net.key, ...res }, "tx-tracker run");
      return res;
    },
    {
      connection: redis,
      concurrency: chains.length,
      schedules: chains.map((c) => ({
        id: `tx-tracker-${c.net.chainId}`,
        everyMs: Math.max(c.net.blockTimeMs, 3_000),
        data: { chainId: c.net.chainId },
      })),
      jobOptions: { attempts: 1, removeOnComplete: { count: 100 }, removeOnFail: { count: 1_000 } },
      onFailed: (job, err) => log.warn({ job: job?.id, err: err.message }, "tx-tracker failed"),
    },
  );
  queues.push(tracker);
  // P5.17 recovery: resolve whatever was PENDING when the previous process stopped, right away.
  await Promise.all(chains.map((c) => tracker.queue.add(QueueName.TX_TRACKER, { chainId: c.net.chainId })));
} else if (db) {
  log.warn(
    "no verified chain has RPC_URLS_<chainId> set: pool-indexer, price-monitor, engine, execution and tx-tracker disabled",
  );
}

const heartbeat = startHeartbeat(redis, {
  queues: queues.map((q) => q.name),
  onError: (e) => log.warn({ err: String(e) }, "heartbeat failed"),
});
log.info(
  { appEnv: env.APP_ENV, queues: queues.map((q) => q.name), chains: chains.map((c) => c.net.key) },
  "worker started",
);

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "shutting down: draining jobs");
  // A hard deadline so a stuck job can't block a deploy forever.
  const deadline = setTimeout(() => {
    log.error("drain timed out after 25s, exiting");
    process.exit(1);
  }, 25_000);
  deadline.unref();
  await Promise.allSettled(queues.map((q) => q.close()));
  await heartbeat.stop();
  await db?.$disconnect();
  await redis.quit().catch(() => redis.disconnect());
  log.info("worker stopped cleanly");
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
