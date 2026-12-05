import { describe, expect, it } from "vitest";
import { Redis } from "ioredis";
import { WORKER_HEARTBEAT_KEY } from "@arb/db";
import { startHeartbeat } from "./heartbeat";

// Integration test against a real Redis. Uses DB 15 so the dev worker's key is untouched.
const url = process.env.REDIS_URL;

describe.skipIf(!url)("heartbeat (real Redis)", () => {
  it("writes a key with TTL and deletes it on stop", async () => {
    const redis = new Redis(`${url!.replace(/\/\d*$/, "")}/15`);
    try {
      const hb = startHeartbeat(redis, { intervalMs: 50, queues: ["q"] });
      await new Promise((r) => setTimeout(r, 120));
      const raw = await redis.get(WORKER_HEARTBEAT_KEY);
      expect(JSON.parse(raw!)).toMatchObject({ pid: process.pid, queues: ["q"] });
      expect(await redis.ttl(WORKER_HEARTBEAT_KEY)).toBeGreaterThan(0);
      await hb.stop();
      expect(await redis.get(WORKER_HEARTBEAT_KEY)).toBeNull();
    } finally {
      redis.disconnect();
    }
  });
});
