import { describe, expect, it } from "vitest";
import { probePostgres, probeRedis } from "./probe";

describe("probes never throw", () => {
  it("reports a missing DATABASE_URL", async () => {
    expect(await probePostgres(undefined)).toMatchObject({ ok: false, error: "DATABASE_URL not set" });
  });
  it("reports an unreachable Postgres", async () => {
    const r = await probePostgres("postgresql://x:y@127.0.0.1:1/none", 500);
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  });
  it("reports an unreachable Redis", async () => {
    const r = await probeRedis("redis://127.0.0.1:1", 500);
    expect(r.ok).toBe(false);
  });
  it.skipIf(!process.env.REDIS_URL)("reaches the configured Redis", async () => {
    expect((await probeRedis(process.env.REDIS_URL!)).ok).toBe(true);
  });
});
