import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { listUsers, setUserRole } from "@arb/db";
import { KillSwitchRequestSchema, KillSwitchStateSchema, PageQuerySchema, UserRoleSchema } from "@arb/shared";
import { principalOf, requireAdmin } from "../auth/principal";
import { type AppDeps, needDb } from "../context";
import { conflict, jsonSafe, notFound } from "../errors";
import { publishEvent } from "@arb/execution";
import { GLOBAL_KILL_SWITCH_KEY, getKillSwitch, setKillSwitch } from "@arb/execution";

/**
 * Admin (P5.3): token/DEX allowlists, user roles and the global kill switch. Session + ADMIN role only, and
 * every change is audit-logged by the global audit hook. Note: `pnpm db:seed` re-syncs allowlists from the
 * registry, so durable changes belong in packages/config/networks/*.json.
 */
export const adminRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (base, { deps }) => {
  const app = base.withTypeProvider<ZodTypeProvider>();
  app.addHook("preHandler", requireAdmin);
  const IdParams = z.object({ id: z.uuid() });

  app.get(
    "/admin/kill-switch",
    { schema: { tags: ["admin"], summary: "Global kill switch state", response: { 200: KillSwitchStateSchema } } },
    async () => getKillSwitch(deps.redis, GLOBAL_KILL_SWITCH_KEY),
  );
  app.post(
    "/admin/kill-switch",
    {
      schema: {
        tags: ["admin"],
        summary: "Engage/release the global kill switch",
        body: KillSwitchRequestSchema,
        response: { 200: KillSwitchStateSchema },
      },
    },
    async (req) => {
      const state = await setKillSwitch(
        deps.redis,
        GLOBAL_KILL_SWITCH_KEY,
        req.body.enabled,
        req.body.reason,
        principalOf(req).userId,
      );
      await publishEvent(deps.redis, "system", "kill_switch", {
        enabled: state.enabled,
        reason: state.reason,
        updatedAt: state.updatedAt,
      });
      return state;
    },
  );

  app.patch(
    "/admin/tokens/:id",
    {
      schema: {
        tags: ["admin"],
        summary: "Allowlist or de-list a token",
        params: IdParams,
        body: z.object({ isAllowlisted: z.boolean() }),
        response: { 200: z.object({ id: z.uuid(), isAllowlisted: z.boolean() }) },
      },
    },
    async (req) => {
      const db = needDb(deps);
      const r = await db.token.updateMany({
        where: { id: req.params.id },
        data: { isAllowlisted: req.body.isAllowlisted },
      });
      if (r.count !== 1) throw notFound("token");
      return { id: req.params.id, isAllowlisted: req.body.isAllowlisted };
    },
  );
  app.patch(
    "/admin/dexes/:id",
    {
      schema: {
        tags: ["admin"],
        summary: "Enable or disable a DEX",
        params: IdParams,
        body: z.object({ isActive: z.boolean() }),
        response: { 200: z.object({ id: z.uuid(), isActive: z.boolean() }) },
      },
    },
    async (req) => {
      const db = needDb(deps);
      const r = await db.dex.updateMany({ where: { id: req.params.id }, data: { isActive: req.body.isActive } });
      if (r.count !== 1) throw notFound("DEX");
      return { id: req.params.id, isActive: req.body.isActive };
    },
  );

  app.get(
    "/admin/users",
    { schema: { tags: ["admin"], summary: "Users", querystring: PageQuerySchema } },
    async (req) => {
      const rows = await listUsers(needDb(deps), req.query);
      const more = rows.length > req.query.limit;
      const items = rows.slice(0, req.query.limit);
      return jsonSafe({ items, nextCursor: more ? (items.at(-1)?.id ?? null) : null });
    },
  );
  app.patch(
    "/admin/users/:id/role",
    {
      schema: {
        tags: ["admin"],
        summary: "Change a user's role",
        params: IdParams,
        body: z.object({ role: UserRoleSchema }),
      },
    },
    async (req) => {
      if (req.params.id === principalOf(req).userId)
        throw conflict("SELF_ROLE_CHANGE", "admins can't change their own role");
      const db = needDb(deps);
      const exists = await db.user.findUnique({ where: { id: req.params.id }, select: { id: true } });
      if (!exists) throw notFound("user");
      return setUserRole(db, req.params.id, req.body.role);
    },
  );
};
