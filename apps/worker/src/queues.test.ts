import { randomUUID } from "node:crypto";
import { executionJobId } from "@arb/execution";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, describe, expect, it } from "vitest";
import { QueueName, startQueue } from "./queues";

// Real Redis, DB 15 and a unique key prefix: never touches the dev worker's queues.
const url = process.env.REDIS_URL;

describe.skipIf(!url)("BullMQ queues (real Redis)", () => {
  const redis = url ? new Redis(`${url.replace(/\/\d*$/, "")}/15`, { maxRetriesPerRequest: null }) : undefined;
  const prefix = `test-${process.pid}-${Date.now().toString(36)}`;

  afterAll(async () => {
    if (!redis) return;
    const keys = await redis.keys(`${prefix}:*`);
    if (keys.length) await redis.del(...keys);
    redis.disconnect();
  });

  it("processes jobs and drains the in-flight job on close", async () => {
    const done: string[] = [];
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const q = await startQueue(
      QueueName.MAINTENANCE,
      async (job) => {
        if (job.name === "slow") await slow;
        done.push(job.name);
        return job.name;
      },
      { connection: redis!, prefix },
    );
    await q.queue.add("fast", {});
    await q.queue.add("slow", {});
    await expect.poll(() => done, { timeout: 5_000 }).toContain("fast");
    await expect.poll(async () => q.worker.isRunning() && (await q.queue.getActiveCount()), { timeout: 5_000 }).toBe(1);
    const closing = q.close();
    setTimeout(release, 100);
    await closing;
    expect(done).toEqual(["fast", "slow"]); // close() waited for "slow" instead of abandoning it
  }, 15_000);

  it("accepts the execution job id the API enqueues, once per (opportunity, strategy)", async () => {
    const queue = new Queue(QueueName.EXECUTION, { connection: redis!, prefix: `${prefix}-x` });
    const [opp, strategy] = [randomUUID(), randomUUID()];
    // The old `${opp}:${strategy}` id was refused by BullMQ ("Custom Id cannot contain :").
    await expect(queue.add("execute", {}, { jobId: `${opp}:${strategy}` })).rejects.toThrow(/cannot contain :/);
    const jobId = executionJobId(opp, strategy);
    expect((await queue.add("execute", {}, { jobId })).id).toBe(jobId);
    await queue.add("execute", {}, { jobId }); // a repeat request is deduplicated, not queued twice
    expect(await queue.getJobCountByTypes("waiting")).toBe(1);
    await queue.close();
    const keys = await redis!.keys(`${prefix}-x:*`);
    if (keys.length) await redis!.del(...keys);
  });

  it("registers the schedule idempotently", async () => {
    const q = await startQueue(QueueName.MAINTENANCE, () => Promise.resolve(), {
      connection: redis!,
      prefix: `${prefix}-s`,
      everyMs: 60_000,
    });
    await q.queue.upsertJobScheduler(`${QueueName.MAINTENANCE}-every`, { every: 60_000 }, { name: "maintenance" });
    expect(await q.queue.getJobSchedulersCount()).toBe(1);
    await q.close();
    const keys = await redis!.keys(`${prefix}-s:*`);
    if (keys.length) await redis!.del(...keys);
  });
});
