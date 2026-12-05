import type { z } from "zod";
import { ErrorBodySchema } from "@arb/shared";

/**
 * API client. Same-origin by default (Vite proxies /api → API_PORT); override with VITE_API_URL.
 * Every response is validated against the shared Zod schema (the trust boundary, ADR-003). The access
 * token lives in memory only; the refresh token is an httpOnly cookie the browser sends to /auth/refresh.
 */
const BASE = import.meta.env.VITE_API_URL ?? "";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type Listener = (token: string | null) => void;
let accessToken: string | null = null;
const listeners = new Set<Listener>();
let refreshing: Promise<boolean> | null = null;

export const authToken = {
  get: () => accessToken,
  set: (t: string | null) => {
    accessToken = t;
    for (const l of listeners) l(t);
  },
  subscribe: (l: Listener) => {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  },
};

/** One refresh at a time; resolves false when the cookie is missing/expired/reused. */
export function refreshSession(onSession?: (body: unknown) => void): Promise<boolean> {
  refreshing ??= (async () => {
    try {
      const res = await fetch(`${BASE}/api/v1/auth/refresh`, { method: "POST", credentials: "include" });
      if (!res.ok) {
        authToken.set(null);
        return false;
      }
      const body: unknown = await res.json();
      if (typeof body === "object" && body !== null && "accessToken" in body && typeof body.accessToken === "string") {
        authToken.set(body.accessToken);
        onSession?.(body);
        return true;
      }
      return false;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

async function toError(res: Response): Promise<ApiError> {
  const body: unknown = await res.json().catch(() => null);
  const parsed = ErrorBodySchema.safeParse(body);
  if (parsed.success)
    return new ApiError(res.status, parsed.data.error.code, parsed.data.error.message, parsed.data.error.details);
  return new ApiError(res.status, "HTTP_ERROR", `${res.status} ${res.statusText}`);
}

export async function request<S extends z.ZodType>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  schema: S,
  body?: unknown,
  retried = false,
): Promise<z.infer<S>> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (accessToken) headers["authorization"] = `Bearer ${accessToken}`;
  const res = await fetch(`${BASE}/api/v1${path}`, {
    method,
    headers,
    credentials: "include",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (res.status === 401 && !retried && accessToken && (await refreshSession())) {
    return request(method, path, schema, body, true);
  }
  if (!res.ok && !(res.status === 503 && path === "/health")) throw await toError(res);
  const json: unknown = await res.json();
  const parsed = schema.safeParse(json);
  if (!parsed.success)
    throw new ApiError(
      res.status,
      "BAD_RESPONSE",
      `unexpected response from ${path}: ${parsed.error.issues[0]?.message ?? "invalid"}`,
    );
  return parsed.data;
}

export const api = {
  get: <S extends z.ZodType>(path: string, schema: S) => request("GET", path, schema),
  post: <S extends z.ZodType>(path: string, schema: S, body?: unknown) => request("POST", path, schema, body ?? {}),
  patch: <S extends z.ZodType>(path: string, schema: S, body: unknown) => request("PATCH", path, schema, body),
  del: <S extends z.ZodType>(path: string, schema: S) => request("DELETE", path, schema),
};

/** Query string from defined values only. */
export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}
