/** Redis key the worker refreshes; the API health check reads it (docs/architecture.md, Redis keyspace). */
export const WORKER_HEARTBEAT_KEY = "worker:heartbeat";
export const WORKER_HEARTBEAT_TTL_SEC = 15;

export interface WorkerHeartbeat {
  pid: number;
  startedAt: string;
  beatAt: string;
  queues: string[];
}
