import { type ConnectionOptions, type Job, type JobSchedulerTemplateOptions, Queue, Worker } from "bullmq";

/**
 * BullMQ queues (ADR-004). Phase 2+ adds pool-indexer, price-monitor, engine, execution and
 * tx-tracker here. Every queue gets the same defaults: bounded retries with backoff, and finished
 * jobs trimmed so Redis doesn't grow without limit.
 */
export const QueueName = {
  /** Housekeeping on a schedule: expire stale opportunities (P1.9). */
  MAINTENANCE: "maintenance",
  /** Per chain, every few minutes: discover + validate pools (P2.13). */
  POOL_INDEXER: "pool-indexer",
  /** Per chain, about once per block: refresh pool states into Redis (P2.14). */
  PRICE_MONITOR: "price-monitor",
  /** Per chain, after each price-monitor refresh: find and price opportunities (P3.15). */
  ENGINE: "engine",
  /** Automated execution jobs, enqueued by the API (jobId = executionJobId(opportunityId, strategyId)) (P5.15). */
  EXECUTION: "execution",
  /** Per chain, every few seconds: resolve PENDING transactions from receipts (P5.16). */
  TX_TRACKER: "tx-tracker",
} as const;
export type QueueName = (typeof QueueName)[keyof typeof QueueName];

export const DEFAULT_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: "exponential", delay: 1_000 },
  removeOnComplete: { count: 1_000, age: 24 * 3600 },
  removeOnFail: { count: 5_000, age: 7 * 24 * 3600 },
} as const;

export type Processor<T = unknown, R = unknown> = (job: Job<T, R>) => Promise<R>;

export interface QueueHandle {
  name: QueueName;
  queue: Queue;
  worker: Worker;
  /** Stop taking new jobs and wait for in-flight ones to finish (graceful drain). */
  close(): Promise<void>;
}

export interface StartQueueOptions {
  connection: ConnectionOptions;
  /** Redis key prefix; tests use their own so they never touch the dev queues. */
  prefix?: string;
  concurrency?: number;
  /** Repeat the job every N ms via a job scheduler (idempotent upsert, survives restarts). */
  everyMs?: number;
  /** Several schedules on one queue, each with its own job data (e.g. one per chain). */
  schedules?: ReadonlyArray<{ id: string; everyMs: number; data: unknown }>;
  /** Job options overriding DEFAULT_JOB_OPTIONS (e.g. no retries for per-block jobs). */
  jobOptions?: JobSchedulerTemplateOptions;
  onFailed?: (job: Job | undefined, err: Error) => void;
}

export async function startQueue(name: QueueName, processor: Processor, opts: StartQueueOptions): Promise<QueueHandle> {
  const prefix = opts.prefix ?? "arb";
  const queue = new Queue(name, { connection: opts.connection, prefix, defaultJobOptions: DEFAULT_JOB_OPTIONS });
  const worker = new Worker(name, processor, {
    connection: opts.connection,
    prefix,
    concurrency: opts.concurrency ?? 1,
  });
  if (opts.onFailed) worker.on("failed", opts.onFailed);
  if (opts.everyMs) await queue.upsertJobScheduler(`${name}-every`, { every: opts.everyMs }, { name });
  for (const sch of opts.schedules ?? []) {
    // oxlint-disable-next-line no-await-in-loop -- a handful of idempotent upserts at startup
    await queue.upsertJobScheduler(
      sch.id,
      { every: sch.everyMs },
      { name, data: sch.data, ...(opts.jobOptions ? { opts: opts.jobOptions } : {}) },
    );
  }
  return {
    name,
    queue,
    worker,
    async close() {
      await worker.close(); // waits for the active job(s) to complete
      await queue.close();
    },
  };
}
