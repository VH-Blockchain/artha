import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { loadEnv } from "@arb/config";
import { createDb } from "@arb/db";
import { buildApp } from "./app";
import { startTracing } from "./plugins/tracing";

const env = loadEnv();
const stopTracing = startTracing(env.OTEL_EXPORTER_OTLP_ENDPOINT, "arb-api");

// Commands and pub/sub need separate connections (a subscribed connection can't run commands).
const redis = new Redis(env.REDIS_URL, { maxRetriesPerRequest: 3 });
const subscriber = redis.duplicate();
const db = env.DATABASE_URL ? createDb(env.DATABASE_URL, { max: 10 }) : undefined;
// Same name/prefix as the worker's QueueName.EXECUTION (consumed in P5.15).
const executionQueue = new Queue("execution", {
  connection: redis.duplicate({ maxRetriesPerRequest: null }),
  prefix: "arb",
  defaultJobOptions: { attempts: 1, removeOnComplete: { count: 1_000 }, removeOnFail: { count: 5_000 } },
});

const app = await buildApp({
  env,
  db,
  redis,
  subscriber,
  executionQueue,
  rateLimit: { max: env.RATE_LIMIT_MAX, timeWindow: env.RATE_LIMIT_WINDOW },
});

const shutdown = async (signal: string) => {
  app.log.info({ signal }, "shutting down");
  await app.close();
  await executionQueue.close();
  await db?.$disconnect();
  await Promise.allSettled([redis.quit(), subscriber.quit()]);
  await stopTracing();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await app.listen({ host: env.API_HOST, port: env.API_PORT });
  app.log.info(`API docs: http://${env.API_HOST}:${env.API_PORT}/docs`);
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
