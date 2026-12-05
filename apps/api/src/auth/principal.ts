import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Db } from "@arb/db";
import { findActiveApiKey } from "@arb/db";
import type { ApiKeyScope } from "@arb/shared";
import { AppError, forbidden, unauthorized } from "../errors";
import type { JwtService } from "./jwt";

/**
 * Who is calling (P5.1–P5.3). Resolved once per request in a global onRequest hook, before rate limiting,
 * so limits key on the user. Routes then declare what they need with the guards below.
 *  - `Authorization: Bearer <access JWT>`: a dashboard session, full user rights.
 *  - `X-API-Key: arb_…`: programmatic access with the key's scopes only, never admin or key management.
 */
export interface Principal {
  userId: string;
  role: "USER" | "ADMIN";
  address: string;
  via: "jwt" | "apikey";
  scopes: ReadonlySet<ApiKeyScope> | "all";
}

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
    /** Set when credentials were presented but rejected (an invalid token is never silently ignored). */
    authError: string | null;
  }
}

export const API_KEY_PREFIX = "arb_";
export const hashApiKey = (key: string) => createHash("sha256").update(key).digest("hex");

export function registerPrincipalResolver(app: FastifyInstance, deps: { jwt: JwtService; db: Db | undefined }) {
  app.decorateRequest("principal", null);
  app.decorateRequest("authError", null);
  app.addHook("onRequest", async (req) => {
    const header = req.headers.authorization;
    const apiKey = req.headers["x-api-key"];
    if (typeof header === "string" && header.startsWith("Bearer ")) {
      try {
        const c = await deps.jwt.verify(header.slice(7).trim());
        req.principal = { userId: c.sub, role: c.role, address: c.addr, via: "jwt", scopes: "all" };
      } catch {
        req.authError = "invalid or expired access token";
      }
      return;
    }
    if (typeof apiKey === "string" && apiKey.length > 0) {
      if (!deps.db || !apiKey.startsWith(API_KEY_PREFIX)) {
        req.authError = "invalid API key";
        return;
      }
      const key = await findActiveApiKey(deps.db, hashApiKey(apiKey));
      const address = key?.user.wallets[0]?.address;
      if (!key || !address) {
        req.authError = "invalid or revoked API key";
        return;
      }
      req.principal = {
        userId: key.user.id,
        role: key.user.role,
        address,
        via: "apikey",
        scopes: new Set(
          key.scopes.filter((s): s is ApiKeyScope => s === "read" || s === "simulate" || s === "strategy:write"),
        ),
      };
    }
  });
}

type Guard = (req: FastifyRequest, reply: FastifyReply) => Promise<void>;

/** Any authenticated caller (JWT or API key) holding `scope` (JWT sessions hold every scope). */
export const requireAuth =
  (scope?: ApiKeyScope): Guard =>
  async (req) => {
    if (req.authError) throw unauthorized(req.authError);
    const p = req.principal;
    if (!p) throw unauthorized();
    if (scope && p.scopes !== "all" && !p.scopes.has(scope)) {
      throw new AppError(403, "INSUFFICIENT_SCOPE", `API key lacks the "${scope}" scope`);
    }
  };

/** Optional auth: anonymous is fine, but presented-and-invalid credentials are a 401. */
export const optionalAuth: Guard = async (req) => {
  if (req.authError) throw unauthorized(req.authError);
};

/** A browser session only (API keys can't manage keys, sessions or admin settings). */
export const requireSession: Guard = async (req) => {
  if (req.authError) throw unauthorized(req.authError);
  if (!req.principal) throw unauthorized();
  if (req.principal.via !== "jwt") throw forbidden("this endpoint requires a signed-in session, not an API key");
};

export const requireAdmin: Guard = async (req, reply) => {
  await requireSession(req, reply);
  if (req.principal?.role !== "ADMIN") throw forbidden("admin only");
};

export function principalOf(req: FastifyRequest): Principal {
  if (!req.principal) throw unauthorized();
  return req.principal;
}
