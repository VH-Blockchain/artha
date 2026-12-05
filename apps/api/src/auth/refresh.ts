import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Redis } from "ioredis";

/**
 * Refresh tokens (ADR-009): opaque random values, stored only as SHA-256 in Redis, rotated on every use.
 * Each login starts a *family*. Presenting a token that was already rotated away means it leaked, so the
 * whole family is revoked (refresh-token reuse detection, OAuth 2.0 Security BCP §4.14).
 */
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const tokenKey = (h: string) => `auth:rt:${h}`;
const familyKey = (f: string) => `auth:rtfam:${f}`;

export interface RefreshRecord {
  userId: string;
  family: string;
}

function parseRecord(raw: string): RefreshRecord | null {
  try {
    const v: unknown = JSON.parse(raw);
    if (
      typeof v === "object" &&
      v !== null &&
      "userId" in v &&
      "family" in v &&
      typeof v.userId === "string" &&
      typeof v.family === "string"
    ) {
      return { userId: v.userId, family: v.family };
    }
  } catch {
    // fall through
  }
  return null;
}

export type RotateResult =
  { ok: true; token: string; record: RefreshRecord } | { ok: false; reason: "unknown" | "reused" };

export class RefreshStore {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds: number,
  ) {}

  get ttl(): number {
    return this.ttlSeconds;
  }

  private async put(userId: string, family: string): Promise<string> {
    const token = randomBytes(32).toString("base64url");
    const h = sha(token);
    await this.redis
      .multi()
      .set(tokenKey(h), JSON.stringify({ userId, family }), "EX", this.ttlSeconds)
      .set(familyKey(family), h, "EX", this.ttlSeconds)
      .exec();
    return token;
  }

  issue(userId: string): Promise<string> {
    return this.put(userId, randomUUID());
  }

  async rotate(token: string): Promise<RotateResult> {
    const h = sha(token);
    const raw = await this.redis.get(tokenKey(h));
    const record = raw ? parseRecord(raw) : null;
    if (!record) return { ok: false, reason: "unknown" };
    const current = await this.redis.get(familyKey(record.family));
    if (current !== h) {
      // An old member of the family: someone replayed it. Kill the family.
      await this.redis.del(familyKey(record.family), tokenKey(h));
      return { ok: false, reason: "reused" };
    }
    // Keep the old token (marked) until its TTL, so a replay is still recognised as reuse.
    const next = await this.put(record.userId, record.family);
    return { ok: true, token: next, record };
  }

  async revoke(token: string): Promise<void> {
    const h = sha(token);
    const raw = await this.redis.get(tokenKey(h));
    const record = raw ? parseRecord(raw) : null;
    if (!record) return;
    await this.redis.del(tokenKey(h), familyKey(record.family));
  }
}
