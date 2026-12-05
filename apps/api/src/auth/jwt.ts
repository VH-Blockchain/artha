import { randomBytes } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";

/**
 * Access tokens (ADR-009): HS256 JWT, 15 min by default. Claims: sub (user id), role, addr (wallet).
 * Refresh tokens are opaque and live in Redis (refresh.ts), never in a JWT.
 */
export interface AccessClaims {
  sub: string;
  role: "USER" | "ADMIN";
  addr: string;
}

const ISSUER = "arb-api";
const AUDIENCE = "arb";

export class JwtService {
  private readonly key: Uint8Array;
  /** Verify-only keys: the previous secret during a rotation (P7.5). */
  private readonly previous: Uint8Array[];
  readonly ephemeral: boolean;

  /** Without a secret (dev/test only: config refuses this in staging/production), a random per-process key. */
  constructor(
    secret: string | undefined,
    private readonly ttlSeconds: number,
    previousSecret?: string,
  ) {
    this.ephemeral = !secret;
    const enc = new TextEncoder();
    this.key = enc.encode(secret ?? randomBytes(48).toString("base64"));
    this.previous = previousSecret && previousSecret !== secret ? [enc.encode(previousSecret)] : [];
  }

  get ttl(): number {
    return this.ttlSeconds;
  }

  async sign(c: AccessClaims): Promise<string> {
    return new SignJWT({ role: c.role, addr: c.addr, typ: "access" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(c.sub)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt()
      .setExpirationTime(`${this.ttlSeconds}s`)
      .sign(this.key);
  }

  /** Throws on a bad signature, expiry, wrong issuer/audience or a non-access token. */
  async verify(token: string): Promise<AccessClaims> {
    const payload = await this.verifyWithAnyKey(token);
    if (payload["typ"] !== "access" || typeof payload.sub !== "string") throw new Error("not an access token");
    const role = payload["role"];
    const addr = payload["addr"];
    if ((role !== "USER" && role !== "ADMIN") || typeof addr !== "string") throw new Error("malformed claims");
    return { sub: payload.sub, role, addr };
  }

  /** Current key first; during a rotation, tokens signed with the previous key verify until they expire. */
  private async verifyWithAnyKey(token: string) {
    const opts = { issuer: ISSUER, audience: AUDIENCE, algorithms: ["HS256"] };
    try {
      return (await jwtVerify(token, this.key, opts)).payload;
    } catch (e) {
      for (const k of this.previous) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- at most one previous key
          return (await jwtVerify(token, k, opts)).payload;
        } catch {
          /* try the next key */
        }
      }
      throw e;
    }
  }
}
