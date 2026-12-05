import type { Redis } from "ioredis";
import type { Env } from "@arb/config";
import type { Db } from "@arb/db";
import type { JwtService } from "./auth/jwt";
import type { RefreshStore } from "./auth/refresh";
import { unavailable } from "./errors";
import type { ChainResolver } from "@arb/execution";

/** Everything routes need, injected so tests can swap any piece. */
export interface AppDeps {
  env: Env;
  db: Db | undefined;
  redis: Redis;
  jwt: JwtService;
  refresh: RefreshStore;
  chains: ChainResolver;
  /** BullMQ execution queue (P5.7 automated mode); consumed by the execution worker (P5.15). */
  executionQueue:
    { add(name: string, data: unknown, opts: { jobId: string }): Promise<{ id?: string | undefined }> } | undefined;
}

export function needDb(deps: AppDeps) {
  if (!deps.db) throw unavailable("DB_UNAVAILABLE", "DATABASE_URL is not configured");
  return deps.db;
}
