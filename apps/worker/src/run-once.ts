/**
 * pnpm --filter @arb/worker jobs:once
 *
 * Runs pool-indexer once, then price-monitor + engine three times, for every enabled chain (verified registry
 * entry with RPC_URLS_<chainId> set), printing each result. It writes to the same Postgres and Redis
 * as the worker. Meant for setup checks and debugging, without BullMQ in the way.
 */
/* oxlint-disable no-console, no-await-in-loop -- a sequential CLI script */
import { loadEnv } from "@arb/config";
import { createDb } from "@arb/db";
import { Redis } from "ioredis";
import { enabledChains, poolIndexerDeps, priceMonitorDeps } from "./chains";
import { runPoolIndexer } from "./jobs/pool-indexer";
import { runPriceMonitor } from "./jobs/price-monitor";
import { EngineRunner } from "./jobs/engine-run";
import { engineIO } from "./engine-io";
import { engineConfig } from "@arb/engine";

const env = loadEnv();
if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const chains = enabledChains();
if (!chains.length) throw new Error("no enabled chain: set RPC_URLS_<chainId> for a verified network");
const redis = new Redis(env.REDIS_URL);
const db = createDb(env.DATABASE_URL, { max: 2 });
try {
  for (const c of chains) {
    let t = Date.now();
    const idx = await runPoolIndexer(poolIndexerDeps(c, db, redis));
    console.log(`${c.net.key} pool-indexer ${Date.now() - t}ms`, idx);
    const mon = priceMonitorDeps(c, db, redis);
    const engine = new EngineRunner(engineIO(c, db, redis, engineConfig()));
    for (let i = 0; i < 3; i++) {
      t = Date.now();
      const res = await runPriceMonitor(mon);
      console.log(`${c.net.key} price-monitor ${Date.now() - t}ms`, res);
      t = Date.now();
      const eng = await engine.run();
      console.log(`${c.net.key} engine ${Date.now() - t}ms`, eng);
      await new Promise((r) => setTimeout(r, Math.max(c.net.blockTimeMs, 1_000)));
    }
  }
} finally {
  await redis.quit();
  await db.$disconnect();
}
