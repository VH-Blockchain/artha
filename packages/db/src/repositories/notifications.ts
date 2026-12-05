import type { Db } from "../client";
import type { Prisma } from "../generated/prisma/client";

/** In-app notifications (P5.11): stored, then pushed over WS by the caller. */
export async function createNotification(db: Db, n: { userId: string; type: string; payload: Prisma.InputJsonValue }) {
  return db.notification.create({ data: n });
}

export async function listNotifications(
  db: Db,
  userId: string,
  q: { unreadOnly: boolean; cursor?: string | undefined; limit: number },
) {
  const rows = await db.notification.findMany({
    where: { userId, ...(q.unreadOnly ? { readAt: null } : {}) },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: q.limit + 1,
    ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
  });
  const more = rows.length > q.limit;
  const items = rows.slice(0, q.limit);
  return { items, nextCursor: more ? (items.at(-1)?.id ?? null) : null };
}

export async function markNotificationsRead(db: Db, userId: string, ids?: string[]): Promise<number> {
  const r = await db.notification.updateMany({
    where: { userId, readAt: null, ...(ids ? { id: { in: ids } } : {}) },
    data: { readAt: new Date() },
  });
  return r.count;
}
