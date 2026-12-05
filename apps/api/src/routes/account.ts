import { randomBytes } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  analytics,
  insertApiKey,
  listApiKeys,
  listNotifications,
  markNotificationsRead,
  revokeApiKey,
  stopAllStrategies,
} from "@arb/db";
import {
  type ApiKeyScope,
  AnalyticsQuerySchema,
  AnalyticsSchema,
  ApiKeySchema,
  CreateApiKeyRequestSchema,
  CreatedApiKeySchema,
  KillSwitchRequestSchema,
  KillSwitchStateSchema,
  NotificationSchema,
  page,
  PageQuerySchema,
} from "@arb/shared";
import { API_KEY_PREFIX, hashApiKey, principalOf, requireAuth, requireSession } from "../auth/principal";
import { type AppDeps, needDb } from "../context";
import { jsonSafe, notFound } from "../errors";
import { publishEvent } from "@arb/execution";
import { getKillSwitch, setKillSwitch, userKillSwitchKey } from "@arb/execution";

const isScope = (s: string): s is ApiKeyScope => s === "read" || s === "simulate" || s === "strategy:write";

/** API keys (P5.2), analytics (P5.10), notifications (P5.11) and the user kill switch (D11 level 2). */
export const accountRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (base, { deps }) => {
  const app = base.withTypeProvider<ZodTypeProvider>();

  // ── API keys: shown once, SHA-256 stored, session-only management ──
  app.post(
    "/api-keys",
    {
      preHandler: requireSession,
      schema: {
        tags: ["account"],
        summary: "Create an API key (shown once)",
        body: CreateApiKeyRequestSchema,
        response: { 201: CreatedApiKeySchema },
      },
    },
    async (req, reply) => {
      const key = `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
      const row = await insertApiKey(needDb(deps), {
        userId: principalOf(req).userId,
        keyHash: hashApiKey(key),
        prefix: key.slice(0, 12),
        scopes: [...new Set(req.body.scopes)],
        name: req.body.name,
      });
      return reply.code(201).send(
        jsonSafe({
          id: row.id,
          prefix: row.prefix,
          scopes: row.scopes.filter(isScope),
          createdAt: row.createdAt,
          lastUsedAt: null,
          revokedAt: null,
          key,
        }),
      );
    },
  );
  app.get(
    "/api-keys",
    {
      preHandler: requireSession,
      schema: {
        tags: ["account"],
        summary: "Your API keys (no secrets)",
        response: { 200: z.object({ items: z.array(ApiKeySchema) }) },
      },
    },
    async (req) => {
      const rows = await listApiKeys(needDb(deps), principalOf(req).userId);
      return jsonSafe({
        items: rows.map((r) => ({
          id: r.id,
          prefix: r.prefix,
          scopes: r.scopes.filter(isScope),
          createdAt: r.createdAt,
          lastUsedAt: r.lastUsedAt,
          revokedAt: r.revokedAt,
        })),
      });
    },
  );
  app.delete(
    "/api-keys/:id",
    {
      preHandler: requireSession,
      schema: {
        tags: ["account"],
        summary: "Revoke an API key",
        params: z.object({ id: z.uuid() }),
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (req) => {
      if (!(await revokeApiKey(needDb(deps), principalOf(req).userId, req.params.id))) throw notFound("API key");
      return { ok: true as const };
    },
  );

  // ── Analytics: REALIZED only ──
  app.get(
    "/analytics",
    {
      preHandler: requireAuth("read"),
      schema: {
        tags: ["account"],
        summary: "Realized PnL by period, DEX and strategy",
        querystring: AnalyticsQuerySchema,
        response: { 200: AnalyticsSchema },
      },
    },
    async (req) => {
      const q = req.query;
      const to = q.to ? new Date(q.to) : new Date();
      const span = { day: 30, week: 26 * 7, month: 365 }[q.period];
      const from = q.from ? new Date(q.from) : new Date(to.getTime() - span * 86_400_000);
      return jsonSafe(
        await analytics(needDb(deps), {
          userId: principalOf(req).userId,
          period: q.period,
          strategyId: q.strategyId,
          from,
          to,
        }),
      );
    },
  );

  // ── Notifications ──
  app.get(
    "/notifications",
    {
      preHandler: requireAuth("read"),
      schema: {
        tags: ["account"],
        summary: "In-app notifications",
        querystring: PageQuerySchema.extend({ unread: z.coerce.boolean().default(false) }),
        response: { 200: page(NotificationSchema) },
      },
    },
    async (req) => {
      const r = await listNotifications(needDb(deps), principalOf(req).userId, {
        unreadOnly: req.query.unread,
        cursor: req.query.cursor,
        limit: req.query.limit,
      });
      return jsonSafe({
        items: r.items.map((n) => ({
          id: n.id,
          type: n.type,
          payload: n.payload,
          readAt: n.readAt,
          createdAt: n.createdAt,
        })),
        nextCursor: r.nextCursor,
      });
    },
  );
  app.post(
    "/notifications/read",
    {
      preHandler: requireAuth("read"),
      schema: {
        tags: ["account"],
        summary: "Mark notifications read (all when ids is omitted)",
        body: z.object({ ids: z.array(z.uuid()).max(200).optional() }),
        response: { 200: z.object({ updated: z.number().int() }) },
      },
    },
    async (req) => ({ updated: await markNotificationsRead(needDb(deps), principalOf(req).userId, req.body.ids) }),
  );

  // ── User kill switch (D11 level 2): stops every strategy and blocks new automated jobs ──
  app.get(
    "/me/kill-switch",
    {
      preHandler: requireAuth("read"),
      schema: { tags: ["account"], summary: "Your kill switch", response: { 200: KillSwitchStateSchema } },
    },
    async (req) => getKillSwitch(deps.redis, userKillSwitchKey(principalOf(req).userId)),
  );
  app.post(
    "/me/kill-switch",
    {
      preHandler: requireSession,
      schema: {
        tags: ["account"],
        summary: "Engage or release your kill switch",
        body: KillSwitchRequestSchema,
        response: { 200: KillSwitchStateSchema },
      },
    },
    async (req) => {
      const p = principalOf(req);
      const state = await setKillSwitch(
        deps.redis,
        userKillSwitchKey(p.userId),
        req.body.enabled,
        req.body.reason,
        p.userId,
      );
      if (req.body.enabled) {
        for (const id of await stopAllStrategies(needDb(deps), p.userId)) {
          // oxlint-disable-next-line no-await-in-loop -- a few strategies per user
          await publishEvent(deps.redis, `strategies:${p.userId}`, "strategy.status", {
            id,
            status: "STOPPED",
            reason: "user_kill_switch",
          });
        }
      }
      return state;
    },
  );
};
