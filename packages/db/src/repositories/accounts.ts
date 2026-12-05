import type { Db } from "../client";
import type { UserRole } from "../generated/prisma/client";
import { dbAddress } from "../money";

/** Identity and API keys (P5.1–P5.3). Keys are stored as SHA-256 hashes only (ADR-009). */

export async function getUserById(db: Db, id: string) {
  return db.user.findUnique({
    where: { id },
    select: { id: true, role: true, wallets: { where: { isPrimary: true }, select: { address: true }, take: 1 } },
  });
}

export async function setUserRole(db: Db, userId: string, role: UserRole) {
  return db.user.update({ where: { id: userId }, data: { role }, select: { id: true, role: true } });
}

export async function listUsers(db: Db, opts: { cursor?: string; limit: number }) {
  return db.user.findMany({
    orderBy: { id: "asc" },
    take: opts.limit + 1,
    ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
    select: { id: true, role: true, createdAt: true, wallets: { select: { address: true, isPrimary: true } } },
  });
}

export async function findUserIdByWallet(db: Db, address: string): Promise<string | null> {
  const w = await db.wallet.findUnique({ where: { address: dbAddress(address) }, select: { userId: true } });
  return w?.userId ?? null;
}

export async function insertApiKey(
  db: Db,
  k: { userId: string; keyHash: string; prefix: string; scopes: string[]; name?: string | undefined },
) {
  return db.apiKey.create({
    data: { userId: k.userId, keyHash: k.keyHash, prefix: k.prefix, scopes: k.scopes, name: k.name ?? null },
  });
}

/** Active (not revoked) key by hash, with its owner. Updates lastUsedAt at most once a minute. */
export async function findActiveApiKey(db: Db, keyHash: string) {
  const key = await db.apiKey.findUnique({
    where: { keyHash },
    include: {
      user: {
        select: { id: true, role: true, wallets: { where: { isPrimary: true }, select: { address: true }, take: 1 } },
      },
    },
  });
  if (!key || key.revokedAt) return null;
  if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > 60_000) {
    await db.apiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } });
  }
  return key;
}

export async function listApiKeys(db: Db, userId: string) {
  return db.apiKey.findMany({ where: { userId }, orderBy: { createdAt: "desc" } });
}

/** Revokes the caller's own key. Returns false if not found / not theirs / already revoked. */
export async function revokeApiKey(db: Db, userId: string, id: string): Promise<boolean> {
  const r = await db.apiKey.updateMany({ where: { id, userId, revokedAt: null }, data: { revokedAt: new Date() } });
  return r.count === 1;
}
