import { describe, expect, it } from "vitest";
import {
  credentialChecks,
  findLeakyViteVars,
  hygieneChecks,
  serviceChecks,
  toolChecks,
  unknownEnvKeys,
} from "./checks";
import { parseArgs, render } from "./doctor";
import { classify, compareVersions, extractVersion, type Check, type Ctx, type Result } from "./model";
import { findRepoRoot } from "@arb/config";

const repoRoot = findRepoRoot();
const ctx = (env: NodeJS.ProcessEnv = {}, over: Partial<Ctx> = {}): Ctx => ({
  env,
  offline: false,
  repoRoot,
  exec: async () => null,
  ...over,
});
const byId = (list: Check[], id: string) => list.find((c) => c.id === id)!;
const realExec = async (cmd: string, args: string[]) => {
  const { execFileSync } = await import("node:child_process");
  try {
    return execFileSync(cmd, args).toString();
  } catch {
    return null;
  }
};
const status = async (c: Check, cx: Ctx, phase: number) => classify(c, await c.run(cx), phase);

describe("model", () => {
  it("compares versions numerically", () => {
    expect(compareVersions("1.10.0", "1.9")).toBe(1);
    expect(compareVersions("22.12", "22.12.0")).toBe(0);
    expect(compareVersions("20.19.2", "22.12.0")).toBe(-1);
  });
  it("extracts versions from tool output", () => {
    expect(extractVersion("forge Version: 1.5.1-stable")).toBe("1.5.1");
    expect(extractVersion("psql (PostgreSQL) 14.24 (Ubuntu)")).toBe("14.24");
    expect(extractVersion("nope")).toBeNull();
  });
  it("classifies missing items by phase, and invalid ones always as failures", () => {
    const later = { phase: 5 };
    expect(classify(later, { kind: "missing", detail: "" }, 1)).toBe("later");
    expect(classify(later, { kind: "missing", detail: "" }, 5)).toBe("fail");
    expect(classify(later, { kind: "invalid", detail: "" }, 1)).toBe("fail");
    expect(classify({ phase: 1, optional: true }, { kind: "missing", detail: "" }, 8)).toBe("skip");
  });
});

describe("args", () => {
  it("parses flags", () => {
    expect(parseArgs(["--phase", "4", "--offline"])).toEqual({ phase: 4, offline: true, json: false });
    expect(() => parseArgs(["--phase", "9"])).toThrow();
    expect(() => parseArgs(["--bogus"])).toThrow();
  });
});

describe("tool checks", () => {
  it("fails a too-old tool and reports a missing one", async () => {
    const forge = byId(toolChecks, "forge");
    expect(await status(forge, ctx({}, { exec: async () => "forge Version: 0.2.0" }), 1)).toBe("fail");
    expect(await status(forge, ctx({}, { exec: async () => "forge Version: 1.5.1-stable" }), 1)).toBe("pass");
    expect(await status(byId(toolChecks, "slither"), ctx(), 1)).toBe("later");
    expect(await status(byId(toolChecks, "slither"), ctx(), 4)).toBe("fail");
  });
  it("accepts the running Node (tests run on ≥ 22.12)", async () => {
    expect(["pass", "warn"]).toContain(await status(byId(toolChecks, "node"), ctx(), 0));
  });
});

describe("credential checks", () => {
  const rpcEth = byId(credentialChecks, "rpc-ethereum");
  it("treats an unset RPC as later in Phase 1 but a failure in Phase 2", async () => {
    expect(await status(rpcEth, ctx(), 1)).toBe("later");
    expect(await status(rpcEth, ctx(), 2)).toBe("fail");
  });
  it("fails a configured-but-unreachable RPC even before Phase 2, without leaking the key", async () => {
    const outcome = await rpcEth.run(ctx({ RPC_URLS_1: "http://127.0.0.1:1/v2/SECRETKEY123" }));
    expect(classify(rpcEth, outcome, 1)).toBe("fail");
    expect(outcome.detail).not.toContain("SECRETKEY123");
  });
  it("does not call the network with --offline", async () => {
    const o = await rpcEth.run(ctx({ RPC_URLS_1: "http://127.0.0.1:1" }, { offline: true }));
    expect(o.kind).toBe("ok");
    expect(o.detail).toMatch(/--offline/);
  });
  it("validates the WalletConnect project id format", async () => {
    const wc = byId(credentialChecks, "walletconnect");
    expect(await status(wc, ctx({ VITE_WALLETCONNECT_PROJECT_ID: "abc" }), 1)).toBe("fail");
    expect(await status(wc, ctx({ VITE_WALLETCONNECT_PROJECT_ID: "0123456789abcdef0123456789abcdef" }), 6)).toBe(
      "pass",
    );
  });
  it("requires a pinned block for fork tests", async () => {
    const fork = byId(credentialChecks, "fork-archive");
    const o = await fork.run(ctx({ FORK_RPC_URL: "http://127.0.0.1:1" }));
    expect(o).toMatchObject({ kind: "missing", detail: expect.stringMatching(/FORK_BLOCK_NUMBER/) });
  });
});

describe("services and hygiene", () => {
  it("rejects an invalid .env", async () => {
    expect(await status(byId(serviceChecks, "env-file"), ctx({ API_PORT: "99999" }), 1)).toBe("fail");
  });
  it("confirms .env is git-ignored", async () => {
    expect(await status(byId(hygieneChecks, "env-ignored"), ctx({}, { exec: realExec }), 0)).toBe("pass");
  });
});

describe(".env typo detection", () => {
  it("flags unknown keys and suggests the closest real one", () => {
    expect(unknownEnvKeys("DATABSE_URL=x\nAPI_PORT=4000\nRPC_URLS_1=\nFOO_BAR=1\n")).toEqual([
      { key: "DATABSE_URL", suggestion: "DATABASE_URL" },
      { key: "FOO_BAR" },
    ]);
  });
  it("rejects invalid per-chain variables in the .env check", async () => {
    expect(await status(byId(serviceChecks, "env-file"), ctx({ RPC_URLS_999: "https://x" }), 1)).toBe("fail");
  });
});

describe("public bundle leak detection", () => {
  it("flags RPC keys and secret-named VITE_ vars, allows the public WalletConnect id", () => {
    expect(
      findLeakyViteVars({
        VITE_RPC: "https://eth-mainnet.g.alchemy.com/v2/abcdefghijklmnop1234", // secret-ok: fake fixture for the leak detector
        VITE_API_KEY: "x",
        VITE_WALLETCONNECT_PROJECT_ID: "0123456789abcdef0123456789abcdef",
        VITE_API_URL: "",
        RPC_URLS_1: "https://eth-mainnet.g.alchemy.com/v2/abcdefghijklmnop1234", // secret-ok: fake fixture
      }).toSorted(),
    ).toEqual(["VITE_API_KEY", "VITE_RPC"]);
  });
});

describe("render", () => {
  it("shows fixes for failures and phase hints for later items", () => {
    const results: Result[] = [
      { id: "a", group: "tools", label: "A", phase: 0, status: "fail", detail: "broken", fix: "do X" },
      { id: "b", group: "credentials", label: "B", phase: 6, status: "later", detail: "unset" },
    ];
    const out = render(results, 1, false);
    expect(out).toContain("→ do X");
    expect(out).toContain("(needed in Phase 6)");
    expect(out).toContain("1 failed");
  });
});
