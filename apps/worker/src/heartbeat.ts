import type { Redis } from "ioredis";
import { WORKER_HEARTBEAT_KEY, WORKER_HEARTBEAT_TTL_SEC, type WorkerHeartbeat } from "@arb/db";

export interface HeartbeatHandle {
  /** Stops beating and deletes the key so health flips to "no heartbeat" immediately. */
  stop(): Promise<void>;
}

/**
 * Writes {pid, beatAt, queues} with a TTL. If the process dies, the key expires
 * and the API health check reports the worker as down.
 */
export function startHeartbeat(
  redis: Redis,
  opts: { intervalMs?: number; queues?: string[]; onError?: (e: unknown) => void } = {},
): HeartbeatHandle {
  const startedAt = new Date().toISOString();
  const beat = async () => {
    const hb: WorkerHeartbeat = {
      pid: process.pid,
      startedAt,
      beatAt: new Date().toISOString(),
      queues: opts.queues ?? [],
    };
    try {
      await redis.set(WORKER_HEARTBEAT_KEY, JSON.stringify(hb), "EX", WORKER_HEARTBEAT_TTL_SEC);
    } catch (e) {
      opts.onError?.(e);
    }
  };
  void beat();
  const timer = setInterval(() => void beat(), opts.intervalMs ?? 5_000);
  return {
    async stop() {
      clearInterval(timer);
      await redis.del(WORKER_HEARTBEAT_KEY).catch(() => undefined);
    },
  };
}
