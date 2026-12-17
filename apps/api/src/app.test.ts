import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import { loadEnv } from "@arb/config";
import { buildApp } from "./app";
import { checkHealth, type HealthDeps } from "./health";

/** Unit-level app tests: no Postgres/Redis (rate limiting off, a stub Redis that is never called). */
const env = loadEnv({ APP_ENV: "test", NODE_ENV: "test", DATABASE_URL: "postgresql://u:p@db/x" }, { dotenv: false });
const up = { ok: true, latencyMs: 1 };
const beat = JSON.stringify({ pid: 1, startedAt: "t", beatAt: "2026-01-01T00:00:00.000Z", queues: [] });
const stubRedis = { status: "ready" } as unknown as Redis; // oxlint-disable-line typescript/no-unsafe-type-assertion -- never called in these tests

function deps(over: Partial<HealthDeps> = {}): HealthDeps {
  return {
    probePostgres: async () => up,
    probeRedis: async () => up,
    readHeartbeat: async () => beat,
    probeRpc: async (url, chainId) => ({ url, ok: true, chainId: chainId ?? 0, blockNumber: "123", latencyMs: 1 }),
    ...over,
  };
}

let app: FastifyInstance;
afterEach(async () => app?.close());
const build = (h: HealthDeps = deps()) =>
  buildApp({ env, healthDeps: h, logger: false, redis: stubRedis, rateLimit: false, chains: () => null });

describe("GET /api/v1/health", () => {
  it("returns 200 ok when every dependency is up", async () => {
    app = await build();
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.status).toBe("ok");
    expect(body.checks.worker).toMatchObject({ ok: true, pid: 1 });
    expect(body.checks.rpc).toEqual([]);
    expect(res.headers["x-request-id"]).toBeTruthy();
  });

  it("returns 503 degraded when Postgres is down", async () => {
    app = await build(deps({ probePostgres: async () => ({ ok: false, latencyMs: 0, error: "refused" }) }));
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ status: "degraded", checks: { postgres: { ok: false, error: "refused" } } });
  });

  it("probes every chain with RPC_URLS_<chainId>, local fixture chains included (P7.6)", async () => {
    const report = await checkHealth(env, deps(), Date.now(), { RPC_URLS_31338: "http://127.0.0.1:8546" });
    expect(report.checks.rpc.map((r) => r.chainId).toSorted((a, b) => a - b)).toEqual([31338]);
  });

  it("reports a missing worker heartbeat", async () => {
    app = await build(deps({ readHeartbeat: async () => null }));
    const body = (await app.inject({ method: "GET", url: "/api/v1/health" })).json();
    expect(body.checks.worker.ok).toBe(false);
    expect(body.status).toBe("degraded");
  });
});

describe("app shell", () => {
  it("lists only the networks with an RPC configured", async () => {
    vi.stubEnv("RPC_URLS_42161", "https://arb.example");
    vi.stubEnv("RPC_URLS_4663", "https://rh.example");
    vi.stubEnv("RPC_URLS_1", "");
    try {
      app = await build();
      const body = (await app.inject({ method: "GET", url: "/api/v1/networks" })).json();
      expect(body.items.map((n: { chainId: number }) => n.chainId).toSorted((a: number, b: number) => a - b)).toEqual([
        4663, 42161,
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("serves OpenAPI with every §16 route", async () => {
    app = await build();
    const res = await app.inject({ method: "GET", url: "/docs/json" });
    expect(res.statusCode).toBe(200);
    const paths = Object.keys(res.json().paths);
    for (const p of [
      "/api/v1/health",
      "/api/v1/auth/nonce",
      "/api/v1/auth/verify",
      "/api/v1/auth/refresh",
      "/api/v1/auth/logout",
      "/api/v1/networks",
      "/api/v1/dexs",
      "/api/v1/tokens",
      "/api/v1/pools",
      "/api/v1/opportunities",
      "/api/v1/opportunities/{id}",
      "/api/v1/opportunities/{id}/simulate",
      "/api/v1/arbitrage/execute",
      "/api/v1/trades",
      "/api/v1/trades/{id}",
      "/api/v1/strategies",
      "/api/v1/strategies/{id}",
      "/api/v1/strategies/{id}/start",
      "/api/v1/strategies/{id}/stop",
      "/api/v1/analytics",
      "/api/v1/api-keys",
      "/api/v1/api-keys/{id}",
      "/api/v1/admin/kill-switch",
      "/api/v1/admin/tokens/{id}",
    ]) {
      expect(paths, p).toContain(p);
    }
  });

  it("returns the uniform error shape on 404 and on auth failures", async () => {
    app = await build();
    const res = await app.inject({ method: "GET", url: "/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatchObject({ code: "NOT_FOUND", requestId: expect.any(String) });
    const unauth = await app.inject({ method: "GET", url: "/api/v1/trades" });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().error.code).toBe("UNAUTHORIZED");
    const bad = await app.inject({ method: "GET", url: "/api/v1/trades", headers: { authorization: "Bearer nope" } });
    expect(bad.json().error).toMatchObject({ code: "UNAUTHORIZED", message: "invalid or expired access token" });
  });

  it("validates input with the shared Zod schemas", async () => {
    app = await build();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/auth/verify",
      payload: { message: "", signature: "nothex" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: "VALIDATION_ERROR", details: expect.any(Array) });
  });

  it("sets security headers", async () => {
    app = await build();
    const res = await app.inject({ method: "GET", url: "/api/v1/networks" });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(res.headers["strict-transport-security"]).toBeDefined();
  });

  it("an unreachable database answers 503 DATABASE_UNAVAILABLE, not 500 (P7.6)", async () => {
    app = await build();
    app.get("/boom", async () => {
      throw Object.assign(new Error("Can't reach database server"), { code: "P1001" });
    });
    const res = await app.inject({ method: "GET", url: "/boom" });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toMatchObject({ code: "DATABASE_UNAVAILABLE", requestId: expect.any(String) });
  });

  it("CORS: only configured origins are allowed, with credentials", async () => {
    app = await build();
    const ok = await app.inject({
      method: "OPTIONS",
      url: "/api/v1/networks",
      headers: { origin: "http://127.0.0.1:5173", "access-control-request-method": "GET" },
    });
    expect(ok.headers["access-control-allow-origin"]).toBe("http://127.0.0.1:5173");
    expect(ok.headers["access-control-allow-credentials"]).toBe("true");
    const bad = await app.inject({
      method: "OPTIONS",
      url: "/api/v1/networks",
      headers: { origin: "https://evil.example", "access-control-request-method": "GET" },
    });
    expect(bad.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
