import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { networks } from "@arb/config";
import { findOrCreateUserByWallet, getUserById } from "@arb/db";
import { NonceResponseSchema, SessionSchema, VerifyRequestSchema } from "@arb/shared";
import { isHex } from "viem";
import { principalOf, requireAuth } from "../auth/principal";
import { issueNonce, SiweError, verifySiwe } from "../auth/siwe";
import { type AppDeps, needDb } from "../context";
import { AppError, unauthorized } from "../errors";

/** SIWE login + refresh rotation (P5.1, ADR-009). The refresh token never leaves its httpOnly cookie. */
export const REFRESH_COOKIE = "arb_rt";
const COOKIE_PATH = "/api/v1/auth";

export const authRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (base, { deps }) => {
  const app = base.withTypeProvider<ZodTypeProvider>();
  const cookieOpts = () =>
    ({
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      path: COOKIE_PATH,
      maxAge: deps.refresh.ttl,
    }) as const;

  const session = async (userId: string) => {
    const db = needDb(deps);
    const user = await getUserById(db, userId);
    const address = user?.wallets[0]?.address;
    if (!user || !address) throw unauthorized("account no longer exists");
    const accessToken = await deps.jwt.sign({ sub: user.id, role: user.role, addr: address });
    return { accessToken, expiresIn: deps.jwt.ttl, user: { id: user.id, role: user.role, address } };
  };

  app.get(
    "/auth/nonce",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      schema: { tags: ["auth"], summary: "Single-use SIWE nonce (5 min)", response: { 200: NonceResponseSchema } },
    },
    async () => {
      const n = await issueNonce(deps.redis);
      return { nonce: n.nonce, expiresAt: n.expiresAt.toISOString() };
    },
  );

  app.post(
    "/auth/verify",
    {
      config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Verify a signed EIP-4361 message: access JWT + refresh cookie",
        body: VerifyRequestSchema,
        response: { 200: SessionSchema },
      },
    },
    async (req, reply) => {
      const db = needDb(deps);
      const signature = req.body.signature;
      if (!isHex(signature)) throw new AppError(400, "VALIDATION_ERROR", "signature must be hex");
      let address: string;
      try {
        ({ address } = await verifySiwe(deps.redis, req.body.message, signature, {
          domain: deps.env.SIWE_DOMAIN,
          uri: deps.env.SIWE_URI,
          loopbackAliases: deps.env.APP_ENV === "development" || deps.env.APP_ENV === "test",
          supportedChainIds: new Set(networks.keys()),
          contractVerifier: async (chainId, a) => {
            const chain = deps.chains(chainId);
            return chain ? chain.client.verifyMessage(a).catch(() => false) : false;
          },
        }));
      } catch (e) {
        if (e instanceof SiweError) throw new AppError(401, `SIWE_${e.reason}`, `sign-in rejected: ${e.reason}`);
        throw e;
      }
      const user = await findOrCreateUserByWallet(db, address);
      const s = await session(user.id);
      reply.setCookie(REFRESH_COOKIE, await deps.refresh.issue(user.id), cookieOpts());
      return s;
    },
  );

  app.post(
    "/auth/refresh",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Rotate the refresh cookie and get a new access JWT",
        response: { 200: SessionSchema },
      },
    },
    async (req, reply) => {
      const token = req.cookies[REFRESH_COOKIE];
      if (!token) throw unauthorized("no refresh cookie");
      const r = await deps.refresh.rotate(token);
      if (!r.ok) {
        reply.clearCookie(REFRESH_COOKIE, { path: COOKIE_PATH });
        throw new AppError(401, r.reason === "reused" ? "REFRESH_REUSED" : "REFRESH_INVALID", "please sign in again");
      }
      reply.setCookie(REFRESH_COOKIE, r.token, cookieOpts());
      return session(r.record.userId);
    },
  );

  app.post(
    "/auth/logout",
    {
      schema: {
        tags: ["auth"],
        summary: "Revoke the refresh token family",
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (req, reply) => {
      const token = req.cookies[REFRESH_COOKIE];
      if (token) await deps.refresh.revoke(token);
      reply.clearCookie(REFRESH_COOKIE, { path: COOKIE_PATH });
      return { ok: true as const };
    },
  );

  app.get(
    "/auth/me",
    {
      preHandler: requireAuth(),
      schema: {
        tags: ["auth"],
        summary: "Current principal",
        response: {
          200: z.object({
            id: z.uuid(),
            role: z.enum(["USER", "ADMIN"]),
            address: z.string(),
            via: z.enum(["jwt", "apikey"]),
            scopes: z.array(z.string()),
          }),
        },
      },
    },
    async (req) => {
      const p = principalOf(req);
      return {
        id: p.userId,
        role: p.role,
        address: p.address,
        via: p.via,
        scopes: p.scopes === "all" ? ["*"] : [...p.scopes],
      };
    },
  );
};
