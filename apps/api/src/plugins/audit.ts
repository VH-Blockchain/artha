import type { FastifyInstance } from "fastify";
import type { Db } from "@arb/db";
import { recordAudit } from "@arb/db";

/**
 * Audit log for every state-changing request (P5.12): POST/PUT/PATCH/DELETE that succeeded. The action is
 * the route pattern (no bodies, so no secrets end up in the log); entity/entityId come from the path.
 */
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function registerAudit(app: FastifyInstance, db: Db | undefined) {
  if (!db) return;
  app.addHook("onResponse", async (req, reply) => {
    if (!MUTATING.has(req.method) || reply.statusCode >= 400) return;
    const route = req.routeOptions.url ?? req.url;
    const segments = route.replace(/^\/api\/v1\//, "").split("/");
    const params: unknown = req.params;
    const entityId =
      typeof params === "object" && params !== null && "id" in params && typeof params.id === "string"
        ? params.id
        : undefined;
    const p = req.principal;
    recordAudit(db, {
      actorType: route.startsWith("/api/v1/admin") ? "ADMIN" : p ? "USER" : "SYSTEM",
      ...(p ? { actorUserId: p.userId } : {}),
      action: `${req.method} ${route}`,
      entity: segments[0] ?? "unknown",
      ...(entityId ? { entityId } : {}),
      ip: req.ip,
      requestId: req.id,
    }).catch((err: unknown) => req.log.error({ err }, "audit log write failed"));
  });
}
