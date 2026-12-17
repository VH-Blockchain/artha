import { describe, expect, it } from "vitest";
import { envSchema, loadEnv, redactUrl, rpcUrlsFor } from "./env";
import { getNetwork, networkSchema, networks } from "./networks";

describe("env", () => {
  it("applies defaults", () => {
    const env = loadEnv({}, { dotenv: false });
    expect(env.API_PORT).toBe(4000);
    expect(env.DEMO_MODE).toBe(false);
    expect(env.CORS_ORIGINS).toEqual(["http://127.0.0.1:5173", "http://localhost:5173"]);
  });
  it("refuses DEMO_MODE in production (ADR-015)", () => {
    expect(() => loadEnv({ APP_ENV: "production", DEMO_MODE: "true" }, { dotenv: false })).toThrow(/ADR-015/);
    expect(
      loadEnv(
        { APP_ENV: "staging", DEMO_MODE: "true", DATABASE_URL: "postgresql://u:p@db/x", JWT_SECRET: "s".repeat(32) },
        { dotenv: false },
      ).DEMO_MODE,
    ).toBe(true);
  });
  it("refuses env operator keys outside development/test (ADR-010)", () => {
    expect(envSchema.safeParse({ APP_ENV: "staging", OPERATOR_KEY_SOURCE: "env-dev-only" }).success).toBe(false);
  });
  it("rejects malformed URLs and ports", () => {
    expect(envSchema.safeParse({ DATABASE_URL: "mysql://x" }).success).toBe(false);
    expect(envSchema.safeParse({ API_PORT: "70000" }).success).toBe(false);
  });
  it("validates credential formats but treats empty values as unset", () => {
    expect(envSchema.safeParse({ VITE_WALLETCONNECT_PROJECT_ID: "not-an-id" }).success).toBe(false);
    expect(envSchema.safeParse({ VITE_WALLETCONNECT_PROJECT_ID: "0123456789abcdef0123456789abcdef" }).success).toBe(
      true,
    );
    expect(
      envSchema.safeParse({ DEPLOYER_ADDRESS: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" })
        .success,
    ).toBe(false); // a key, not an address
    expect(envSchema.safeParse({ FORK_BLOCK_NUMBER: "19000000" }).success).toBe(true);
    expect(envSchema.safeParse({ FORK_BLOCK_NUMBER: "latest" }).success).toBe(false);
    const env = loadEnv({ ETHERSCAN_API_KEY: "  ", FORK_RPC_URL: "" }, { dotenv: false });
    expect(env.ETHERSCAN_API_KEY).toBeUndefined();
    expect(env.FORK_RPC_URL).toBeUndefined();
  });
  it("parses RPC lists in priority order", () => {
    expect(rpcUrlsFor(1, { RPC_URLS_1: " https://a , https://b ," })).toEqual(["https://a", "https://b"]);
    expect(rpcUrlsFor(10, {})).toEqual([]);
  });
  it("redacts RPC keys", () => {
    expect(redactUrl("https://eth-mainnet.example.com/v2/SECRETKEY?x=1")).toBe("https://eth-mainnet.example.com/…");
    expect(redactUrl("http://127.0.0.1:8545")).toBe("http://127.0.0.1:8545");
  });
});

describe("network registry", () => {
  it("contains the target networks (incl. Robinhood Chain) plus sepolia and the local DEX fixture", () => {
    expect([...networks.keys()].toSorted((a, b) => a - b)).toEqual([
      1, 10, 56, 137, 4663, 8453, 31338, 42161, 11155111,
    ]);
  });
  it("has verified protocol entries only for Ethereum, Arbitrum, Base and Robinhood Chain (P1.4), plus the local DEX fixture", () => {
    const verified = [...networks.values()].filter((n) => n.verified && !n.isLocal).map((n) => n.chainId);
    expect(verified.toSorted((a, b) => a - b)).toEqual([1, 4663, 8453, 42161]);
    // 31338: deterministic E2E fixture (e2e/src/fixture.ts), never a real network.
    const local = [...networks.values()].filter((n) => n.verified && n.isLocal).map((n) => n.chainId);
    expect(local).toEqual([31338]);
    for (const n of networks.values()) {
      if (!n.verified) expect(n.dexes.length + n.flashLoanProviders.length + n.tokens.length).toBe(0);
    }
  });
  it("records an official https source for every verified address", () => {
    for (const n of networks.values()) {
      for (const e of [...n.dexes, ...n.flashLoanProviders, ...n.tokens]) expect(e.source).toMatch(/^https:\/\//);
    }
  });
  it("gives every verified chain V2 + V3 DEXes, both flash-loan providers and its wrapped native token", () => {
    for (const id of [1, 8453, 42161]) {
      const n = getNetwork(id);
      expect(n.dexes.map((d) => d.type).toSorted()).toEqual(["UNISWAP_V2", "UNISWAP_V2", "UNISWAP_V3"]);
      expect(n.flashLoanProviders.map((f) => f.key).toSorted()).toEqual(["aave-v3", "balancer-v2"]);
      expect(n.tokens.find((t) => t.address === n.wrappedNative)?.symbol).toBe("WETH");
    }
  });
  it("rejects lowercase addresses and entries on unverified networks", () => {
    const eth = getNetwork(1);
    const lower = { ...eth, wrappedNative: eth.wrappedNative!.toLowerCase() };
    expect(networkSchema.safeParse(lower).success).toBe(false);
    expect(networkSchema.safeParse({ ...eth, verified: false }).success).toBe(false);
    expect(networkSchema.safeParse({ ...eth, tokens: [...eth.tokens, eth.tokens[0]] }).success).toBe(false);
  });
  it("throws on unknown chain", () => {
    expect(getNetwork(1).name).toBe("Ethereum");
    expect(() => getNetwork(999)).toThrow(/Unknown chainId/);
  });
});
