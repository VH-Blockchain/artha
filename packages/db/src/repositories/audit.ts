import type { Db } from "../client";
import type { ActorType, Prisma } from "../generated/prisma/client";

export interface AuditEntry {
  actorType: ActorType;
  actorUserId?: string;
  action: string;
  entity: string;
  entityId?: string;
  before?: Prisma.InputJsonValue;
  after?: Prisma.InputJsonValue;
  ip?: string;
  requestId?: string;
}

/** Append-only audit trail (REQ-SEC). Never update or delete rows. */
export async function recordAudit(db: Db, e: AuditEntry): Promise<void> {
  await db.auditLog.create({
    data: {
      actorType: e.actorType,
      actorUserId: e.actorUserId ?? null,
      action: e.action,
      entity: e.entity,
      entityId: e.entityId ?? null,
      ...(e.before === undefined ? {} : { before: e.before }),
      ...(e.after === undefined ? {} : { after: e.after }),
      ip: e.ip ?? null,
      requestId: e.requestId ?? null,
    },
  });
}
