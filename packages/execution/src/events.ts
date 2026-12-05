import type { Redis } from "ioredis";
import type { Db, Prisma } from "@arb/db";
import { createNotification } from "@arb/db";
import { stringifyJson } from "@arb/shared";

/**
 * Cross-replica WS fan-out (P5.13): anything publishes `{ event, data }` on Redis `ws:{channel}`; every API
 * replica's gateway forwards it to its own subscribers of `{channel}`. Workers use the same convention.
 */
export const WS_REDIS_PREFIX = "ws:";

export async function publishEvent(redis: Redis, channel: string, event: string, data: unknown): Promise<void> {
  await redis.publish(`${WS_REDIS_PREFIX}${channel}`, stringifyJson({ event, data, ts: new Date().toISOString() }));
}

/** P5.11: store an in-app notification and push it to the user's live sessions. */
export async function notify(
  db: Db,
  redis: Redis,
  userId: string,
  type: string,
  payload: Prisma.InputJsonValue,
): Promise<void> {
  const n = await createNotification(db, { userId, type, payload });
  await publishEvent(redis, `notifications:${userId}`, "notification.new", {
    id: n.id,
    type,
    payload,
    createdAt: n.createdAt,
  });
}
