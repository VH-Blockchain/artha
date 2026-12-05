import { join } from "node:path";
import { config as loadDotenv } from "dotenv";
import { z } from "zod";
import { networks } from "./networks";
import { findRepoRoot } from "./paths";

const optionalHttpUrl = z
  .string()
  .regex(/^https?:\/\//, "must be an http(s) URL")
  .optional()
  .or(z.literal("").transform(() => undefined));

const optionalSecret = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const boolFlag = z
  .enum(["true", "false", "1", "0", ""])
  .default("false")
  .transform((v) => v === "true" || v === "1");

/**
 * Validated at boot (fail fast). Single source of truth for environment variables.
 * Adding a variable? Add it here, to .env.example AND to docs/setup/environment.md:
 * `config.test.ts` fails if the three drift apart.
 */
export const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    APP_ENV: z.enum(["development", "test", "staging", "production"]).default("development"),
    DEMO_MODE: boolFlag,
    /**
     * P7.4: staging/production refuse automated trades on public-mempool chains (Ethereum, BSC, Polygon)
     * without PRIVATE_RELAY_URL_<chainId>. true accepts the front-running risk explicitly.
     */
    ALLOW_PUBLIC_MEMPOOL: boolFlag,
    /** Global API rate limit per user (signed in) or per IP, per RATE_LIMIT_WINDOW (P5.12). */
    RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(300),
    RATE_LIMIT_WINDOW: z
      .string()
      .regex(/^\d+ (second|minute|hour)s?$/, 'like "1 minute"')
      .default("1 minute"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
    API_HOST: z.string().min(1).default("127.0.0.1"),
    API_PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
    CORS_ORIGINS: z
      .string()
      .default("http://127.0.0.1:5173,http://localhost:5173")
      .transform((s) =>
        s
          .split(",")
          .map((o) => o.trim())
          .filter(Boolean),
      ),
    DATABASE_URL: z
      .string()
      .regex(/^postgres(ql)?:\/\//, "must be a postgres:// URL")
      .optional(),
    REDIS_URL: z
      .string()
      .regex(/^rediss?:\/\//, "must be a redis:// URL")
      .default("redis://127.0.0.1:6379"),
    LOCAL_RPC_URL: optionalHttpUrl,

    // ---- Auth (ADR-009, P5.1). JWT_SECRET is a server secret: never a VITE_* variable.
    JWT_SECRET: z
      .string()
      .min(32, "JWT_SECRET must be at least 32 characters (e.g. openssl rand -base64 48)")
      .optional()
      .or(z.literal("").transform(() => undefined)),
    /**
     * The previous signing key during a rotation (P7.5): verify-only, so access tokens issued before the
     * switch stay valid until they expire (≤ JWT_ACCESS_TTL_SECONDS). Remove it after one TTL.
     */
    JWT_SECRET_PREVIOUS: z
      .string()
      .min(32, "JWT_SECRET_PREVIOUS must be at least 32 characters")
      .optional()
      .or(z.literal("").transform(() => undefined)),
    JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    REFRESH_TTL_SECONDS: z.coerce
      .number()
      .int()
      .min(3600)
      .max(30 * 86_400)
      .default(7 * 86_400),
    /** EIP-4361 domain the dashboard is served from (host[:port]); SIWE messages for other domains are refused. */
    SIWE_DOMAIN: z.string().min(1).default("127.0.0.1:5173"),
    /** Expected SIWE URI origin (scheme + host). */
    SIWE_URI: z.url().default("http://127.0.0.1:5173"),
    /** OpenTelemetry OTLP/HTTP endpoint (e.g. http://localhost:4318). Tracing is off when unset. */
    OTEL_EXPORTER_OTLP_ENDPOINT: optionalHttpUrl,
    OPERATOR_KEY_SOURCE: z.enum(["kms", "env-dev-only"]).default("kms"),

    // ---- Credentials (BUILD_PLAN §5.2, docs/setup/credentials.md). All optional at boot;
    //      `pnpm preflight --phase N` decides which are required for the phase you're in.
    FORK_RPC_URL: optionalHttpUrl,
    FORK_BLOCK_NUMBER: z
      .string()
      .regex(/^\d+$/, "must be a block number")
      .optional()
      .or(z.literal("").transform(() => undefined)),
    VITE_WALLETCONNECT_PROJECT_ID: z
      .string()
      .regex(/^[0-9a-f]{32}$/, "must be the 32-char hex project id from the Reown (WalletConnect) dashboard")
      .optional()
      .or(z.literal("").transform(() => undefined)),
    ETHERSCAN_API_KEY: optionalSecret,
    COINGECKO_API_KEY: optionalSecret,
    /** PUBLIC address used to deploy on testnets (Phase 8). Never a private key. */
    DEPLOYER_ADDRESS: z
      .string()
      .regex(/^0x[0-9a-fA-F]{40}$/, "must be a 0x-prefixed 20-byte address (public, not a key)")
      .optional()
      .or(z.literal("").transform(() => undefined)),
    /** Identifier of the KMS key holding the operator key (Phase 8). Not the key itself. */
    OPERATOR_KMS_KEY_ID: optionalSecret,
    /** PUBLIC address of the platform operator (users authorize it with setOperator). Not a key. */
    OPERATOR_ADDRESS: z
      .string()
      .regex(/^0x[0-9a-fA-F]{40}$/, "must be a 0x-prefixed 20-byte address (public, not a key)")
      .optional()
      .or(z.literal("").transform(() => undefined)),
    /**
     * Operator private key, ONLY with OPERATOR_KEY_SOURCE=env-dev-only in development/test (anvil keys).
     * Staging/production sign through KMS (Phase 8). Never commit it; never a VITE_* variable.
     */
    OPERATOR_PRIVATE_KEY: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x-prefixed 32-byte hex private key")
      .optional()
      .or(z.literal("").transform(() => undefined)),

    // ---- Frontend (read by Vite at build time; compiled into the PUBLIC bundle, so never secrets)
    VITE_API_URL: optionalHttpUrl,
    /** RPC of the local DEX fixture chain 31338 (e2e/src/fixture.ts) used by the dashboard's wallet transport. */
    VITE_LOCALDEX_RPC_URL: optionalHttpUrl,
  })
  .superRefine((env, ctx) => {
    // ADR-015: fabricated demo data must never reach production.
    if (env.DEMO_MODE && env.APP_ENV === "production") {
      ctx.addIssue({
        code: "custom",
        path: ["DEMO_MODE"],
        message: "DEMO_MODE is not allowed when APP_ENV=production (ADR-015)",
      });
    }
    // ADR-010: plaintext operator keys only for local development / tests.
    if (env.OPERATOR_KEY_SOURCE === "env-dev-only" && !["development", "test"].includes(env.APP_ENV)) {
      ctx.addIssue({
        code: "custom",
        path: ["OPERATOR_KEY_SOURCE"],
        message: "env-dev-only operator key is only allowed in development/test (ADR-010)",
      });
    }

    if (
      env.OPERATOR_PRIVATE_KEY &&
      (env.OPERATOR_KEY_SOURCE !== "env-dev-only" || !["development", "test"].includes(env.APP_ENV))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["OPERATOR_PRIVATE_KEY"],
        message:
          "OPERATOR_PRIVATE_KEY is only allowed with OPERATOR_KEY_SOURCE=env-dev-only in development/test (ADR-010)",
      });
    }

    // ---- Deployed environments (docs/setup/environment.md §3)
    const deployed = env.APP_ENV === "staging" || env.APP_ENV === "production";
    if (deployed && !env.JWT_SECRET) {
      ctx.addIssue({
        code: "custom",
        path: ["JWT_SECRET"],
        message: `JWT_SECRET is required when APP_ENV=${env.APP_ENV}`,
      });
    }
    if (deployed && !env.DATABASE_URL) {
      ctx.addIssue({
        code: "custom",
        path: ["DATABASE_URL"],
        message: `DATABASE_URL is required when APP_ENV=${env.APP_ENV}`,
      });
    }
    if (env.APP_ENV === "production") {
      if (env.NODE_ENV !== "production") {
        ctx.addIssue({
          code: "custom",
          path: ["NODE_ENV"],
          message: "NODE_ENV must be production when APP_ENV=production",
        });
      }
      const badOrigins = env.CORS_ORIGINS.filter((o) => !o.startsWith("https://") || /localhost|127\.0\.0\.1/.test(o));
      if (badOrigins.length) {
        ctx.addIssue({
          code: "custom",
          path: ["CORS_ORIGINS"],
          message: `production CORS origins must be https and not localhost: ${badOrigins.join(", ")}`,
        });
      }
      if (env.OPERATOR_KEY_SOURCE === "kms" && !env.OPERATOR_KMS_KEY_ID) {
        ctx.addIssue({
          code: "custom",
          path: ["OPERATOR_KMS_KEY_ID"],
          message: "OPERATOR_KMS_KEY_ID is required in production (ADR-010)",
        });
      }
    }
  });

/** Per-chain variables. The <chainId> suffix must exist in the network registry. */
export const DYNAMIC_ENV_KEYS = [
  { pattern: /^RPC_URLS_(\d+)$/, list: true, kind: "url", example: "RPC_URLS_<chainId>" },
  { pattern: /^PRIVATE_RELAY_URL_(\d+)$/, list: false, kind: "url", example: "PRIVATE_RELAY_URL_<chainId>" },
  /** Our ExecutorFactory on a chain when the registry has no deployment yet (local forks, Phase 6 dev). */
  { pattern: /^EXECUTOR_FACTORY_(\d+)$/, list: false, kind: "address", example: "EXECUTOR_FACTORY_<chainId>" },
  /**
   * Deployment record written by contracts/scripts/deploy/mainnet.ts (informational; the registry is the source
   * of truth): ARBEXECUTOR_IMPLEMENTATION_<id>, ADAPTER_<DEX>_<id>, FLASH_MODULE_<PROVIDER>_<id>, DEPLOY_ADMIN_<id>.
   */
  {
    pattern:
      /^(?:ARBEXECUTOR_IMPLEMENTATION|ADAPTER_[A-Z0-9_]+|FLASH_MODULE_[A-Z0-9_]+|DEPLOY_ADMIN|DEPLOY_GUARDIAN|DEPLOYER)_(\d+)$/,
    list: false,
    kind: "address",
    example: "ADAPTER_<DEX>_<chainId>",
  },
] as const;

const URL_RE = /^(https?|wss?):\/\/[^\s,]+$/;

/** Validates RPC_URLS_<id> / PRIVATE_RELAY_URL_<id>: known chainId, well-formed URLs. */
export function validateDynamicEnv(source: NodeJS.ProcessEnv): string[] {
  const issues: string[] = [];
  for (const [key, raw] of Object.entries(source)) {
    const def = DYNAMIC_ENV_KEYS.find((d) => d.pattern.test(key));
    if (!def || raw === undefined || raw.trim() === "") continue;
    const chainId = Number.parseInt(def.pattern.exec(key)![1]!, 10);
    if (!networks.has(chainId)) issues.push(`${key}: unknown chainId ${chainId} (not in packages/config/networks)`);
    const values = def.list
      ? raw
          .split(",")
          .map((v) => v.trim())
          .filter(Boolean)
      : [raw.trim()];
    if (!def.list && raw.includes(",")) issues.push(`${key}: takes a single value`);
    for (const v of values) {
      if (def.kind === "url" && !URL_RE.test(v)) issues.push(`${key}: not a valid http(s)/ws(s) URL (${redactUrl(v)})`);
      if (def.kind === "address" && !/^0x[0-9a-fA-F]{40}$/.test(v)) issues.push(`${key}: not a 0x-prefixed address`);
    }
  }
  return issues;
}

/** True for every variable this project reads. Anything else in .env is probably a typo. */
export function isKnownEnvKey(key: string): boolean {
  return key in envSchema.shape || DYNAMIC_ENV_KEYS.some((d) => d.pattern.test(key));
}

export type Env = z.infer<typeof envSchema>;

export interface LoadEnvOptions {
  /** Load <repo>/.env into process.env first (does not override existing vars). Default true. */
  dotenv?: boolean;
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env, opts: LoadEnvOptions = {}): Env {
  if (opts.dotenv ?? true) loadDotenv({ path: join(findRepoRoot(), ".env"), quiet: true });
  const parsed = envSchema.safeParse(source);
  const dynamicIssues = validateDynamicEnv(source);
  if (!parsed.success || dynamicIssues.length) {
    const parts = [...(parsed.success ? [] : [z.prettifyError(parsed.error)]), ...dynamicIssues.map((i) => `✖ ${i}`)];
    throw new Error(
      `Invalid environment configuration (see .env.example, docs/setup/environment.md):\n${parts.join("\n")}`,
    );
  }
  return parsed.data;
}

/** RPC_URLS_<chainId> → ordered list (priority = failover order). */
export function rpcUrlsFor(chainId: number, source: NodeJS.ProcessEnv = process.env): string[] {
  return (source[`RPC_URLS_${chainId}`] ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
}

/** PRIVATE_RELAY_URL_<chainId> (ADR-013), e.g. Flashbots Protect on Ethereum. */
/** ExecutorFactory for a chain: the registry deployment, else EXECUTOR_FACTORY_<chainId> (local forks). */
export function executorFactoryFor(chainId: number, source: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = source[`EXECUTOR_FACTORY_${chainId}`]?.trim();
  return networks.get(chainId)?.deployments.executorFactory ?? (v ? v : undefined);
}

export function privateRelayUrlFor(chainId: number, source: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = source[`PRIVATE_RELAY_URL_${chainId}`]?.trim();
  return v ? v : undefined;
}

/** For logs and API responses: never expose path/query (RPC keys live there). */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname === "/" ? "" : "/…"}`;
  } catch {
    return "<invalid url>";
  }
}
