import type { Redis } from "ioredis";

/**
 * Kill switches (docs/architecture.md D11). Global (admin): the execution service stops submitting and
 * no automated strategy can start. Per user (level 2): no new jobs for that user. Stored in Redis so every
 * API replica and worker sees the same state instantly.
 */
export const GLOBAL_KILL_SWITCH_KEY = "killswitch:global";
export const userKillSwitchKey = (userId: string) => `killswitch:user:${userId}`;

export interface KillSwitchState {
  enabled: boolean;
  reason: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
}

const OFF: KillSwitchState = { enabled: false, reason: null, updatedAt: null, updatedBy: null };

const str = (x: unknown) => (typeof x === "string" ? x : null);

function parse(raw: string | null): KillSwitchState {
  if (!raw) return OFF;
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null) throw new Error("not an object");
    return {
      enabled: "enabled" in v && v.enabled === true,
      reason: "reason" in v ? str(v.reason) : null,
      updatedAt: "updatedAt" in v ? str(v.updatedAt) : null,
      updatedBy: "updatedBy" in v ? str(v.updatedBy) : null,
    };
  } catch {
    // Unreadable state fails safe: treat as engaged.
    return { enabled: true, reason: "unreadable kill-switch state", updatedAt: null, updatedBy: null };
  }
}

export async function getKillSwitch(redis: Redis, key: string): Promise<KillSwitchState> {
  return parse(await redis.get(key));
}

export async function setKillSwitch(
  redis: Redis,
  key: string,
  enabled: boolean,
  reason: string,
  by: string,
): Promise<KillSwitchState> {
  const state: KillSwitchState = { enabled, reason, updatedAt: new Date().toISOString(), updatedBy: by };
  await redis.set(key, JSON.stringify(state));
  return state;
}
