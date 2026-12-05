/**
 * Keeps envSchema (source of truth), .env.example and docs/setup/environment.md in sync.
 * If this fails you added/renamed a variable in one place only: see environment.md §5.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "dotenv";
import { describe, expect, it } from "vitest";
import { DYNAMIC_ENV_KEYS, envSchema, isKnownEnvKey, loadEnv, validateDynamicEnv } from "./env";
import { findRepoRoot } from "./paths";

const root = findRepoRoot();
const exampleText = readFileSync(join(root, ".env.example"), "utf8");
const example = parse(exampleText);
const doc = readFileSync(join(root, "docs/setup/environment.md"), "utf8");
const schemaKeys = Object.keys(envSchema.shape);

describe(".env.example ↔ envSchema ↔ environment.md", () => {
  it("every .env.example key is read by the app (no dead or typo'd keys)", () => {
    expect(Object.keys(example).filter((k) => !isKnownEnvKey(k))).toEqual([]);
  });
  it("every schema key appears in .env.example", () => {
    expect(schemaKeys.filter((k) => !(k in example))).toEqual([]);
  });
  it("every schema key and per-chain pattern is documented", () => {
    const missing = [...schemaKeys, ...DYNAMIC_ENV_KEYS.map((d) => d.example)].filter((k) => !doc.includes(`\`${k}\``));
    expect(missing).toEqual([]);
  });
  it(".env.example itself is a valid development configuration", () => {
    const env = loadEnv(example, { dotenv: false });
    expect(env.APP_ENV).toBe("development");
    expect(env.API_PORT).toBe(4000);
  });
  it(".env.example contains no values for secrets", () => {
    for (const k of ["ETHERSCAN_API_KEY", "COINGECKO_API_KEY", "OPERATOR_KMS_KEY_ID", "FORK_RPC_URL"])
      expect(example[k]).toBe("");
    for (const key of Object.keys(example).filter((k) => k.startsWith("RPC_URLS_"))) expect(example[key]).toBe("");
  });
});

describe("per-chain variables", () => {
  it("accept known chains with well-formed URL lists", () => {
    expect(
      validateDynamicEnv({
        RPC_URLS_1: "https://a.example, wss://b.example",
        PRIVATE_RELAY_URL_1: "https://relay.example",
      }),
    ).toEqual([]);
  });
  it("reject unknown chain ids, bad URLs and lists where one URL is expected", () => {
    const issues = validateDynamicEnv({
      RPC_URLS_999: "https://x",
      RPC_URLS_1: "eth-mainnet.example/v2/SECRETKEY",
      PRIVATE_RELAY_URL_1: "https://a,https://b",
    });
    expect(issues.join("\n")).toMatch(/RPC_URLS_999: unknown chainId 999/);
    expect(issues.join("\n")).toMatch(/RPC_URLS_1: not a valid/);
    expect(issues.join("\n")).toMatch(/PRIVATE_RELAY_URL_1: takes a single value/);
    expect(issues.join("\n")).not.toContain("SECRETKEY"); // redacted
  });
  it("make loadEnv fail fast", () => {
    expect(() => loadEnv({ RPC_URLS_12345: "https://x" }, { dotenv: false })).toThrow(/unknown chainId 12345/);
  });
});

describe("environment tiers (environment.md §3)", () => {
  const prod = {
    APP_ENV: "production",
    NODE_ENV: "production",
    DATABASE_URL: "postgresql://u:p@db/x",
    CORS_ORIGINS: "https://app.example.com",
    OPERATOR_KMS_KEY_ID: "kms-key-1",
    JWT_SECRET: "j".repeat(48),
  };
  it("accepts a complete production config", () => {
    expect(loadEnv(prod, { dotenv: false }).APP_ENV).toBe("production");
  });
  it.each([
    ["DATABASE_URL", { DATABASE_URL: undefined }, /DATABASE_URL is required/],
    ["NODE_ENV", { NODE_ENV: "development" }, /NODE_ENV must be production/],
    ["CORS localhost", { CORS_ORIGINS: "https://app.example.com,http://localhost:5173" }, /CORS origins must be https/],
    ["KMS key id", { OPERATOR_KMS_KEY_ID: undefined }, /OPERATOR_KMS_KEY_ID is required/],
    ["demo mode", { DEMO_MODE: "true" }, /ADR-015/],
    ["JWT secret", { JWT_SECRET: undefined }, /JWT_SECRET is required/],
  ])("rejects production without %s", (_name, over, msg) => {
    expect(() => loadEnv({ ...prod, ...over }, { dotenv: false })).toThrow(msg);
  });
  it("requires DATABASE_URL in staging but not in development", () => {
    expect(() => loadEnv({ APP_ENV: "staging", JWT_SECRET: "x".repeat(32) }, { dotenv: false })).toThrow(
      /DATABASE_URL is required/,
    );
    expect(() => loadEnv({ APP_ENV: "development" }, { dotenv: false })).not.toThrow();
  });
});
