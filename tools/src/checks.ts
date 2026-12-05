import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { probeRpc } from "@arb/chain";
import { envSchema, isKnownEnvKey, privateRelayUrlFor, redactUrl, rpcUrlsFor, validateDynamicEnv } from "@arb/config";
import { parse as parseDotenv } from "dotenv";
import { probePostgres, probeRedis } from "@arb/db";
import { createPublicClient, formatEther, http, isAddress, zeroAddress } from "viem";
import { compareVersions, errorText, extractVersion, type Check, type Ctx, type Outcome } from "./model";

const DOC = "docs/setup/credentials.md";

// ------------------------------------------------------------------ helpers

/** Keys present in a .env file that the app never reads, with the closest known key. */
export function unknownEnvKeys(fileText: string): Array<{ key: string; suggestion?: string }> {
  const known = Object.keys(envSchema.shape);
  return Object.keys(parseDotenv(fileText))
    .filter((k) => !isKnownEnvKey(k))
    .map((key) => {
      const best = known.map((k) => ({ k, d: editDistance(key, k) })).toSorted((a, b) => a.d - b.d)[0];
      return best && best.d <= 3 ? { key, suggestion: best.k } : { key };
    });
}

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
  return dp[a.length]![b.length]!;
}

function toolCheck(opts: {
  id: string;
  label: string;
  cmd: string;
  args?: string[];
  min: string;
  phase: number;
  optional?: boolean;
  fix: string;
}): Check {
  return {
    id: opts.id,
    group: "tools",
    label: opts.label,
    phase: opts.phase,
    ...(opts.optional ? { optional: true } : {}),
    async run(ctx) {
      const out = await ctx.exec(opts.cmd, opts.args ?? ["--version"]);
      if (out === null) return { kind: "missing", detail: "not installed", fix: opts.fix };
      const v = extractVersion(out);
      if (!v) return { kind: "warn", detail: `installed, version unknown (${out.split("\n")[0]})` };
      if (compareVersions(v, opts.min) < 0)
        return { kind: "invalid", detail: `${v} < required ${opts.min}`, fix: opts.fix };
      return { kind: "ok", detail: v };
    },
  };
}

/** Validates every URL in RPC_URLS_<chainId>: right chain, reachable. Keys never printed. */
async function checkRpcList(ctx: Ctx, chainId: number): Promise<Outcome> {
  const urls = rpcUrlsFor(chainId, ctx.env);
  if (urls.length === 0)
    return {
      kind: "missing",
      detail: `RPC_URLS_${chainId} not set`,
      fix: `Add an RPC endpoint, see ${DOC}#1-rpc-provider`,
    };
  if (ctx.offline) return { kind: "ok", detail: `${urls.length} endpoint(s) set (not verified: --offline)` };
  const results = await Promise.all(urls.map((u) => probeRpc(u, chainId)));
  const bad = results.filter((r) => !r.ok);
  if (bad.length === results.length) {
    return {
      kind: "invalid",
      detail: bad.map((b) => `${b.url}: ${b.error}`).join("; "),
      fix: "Check the URL and API key; the chainId must match",
    };
  }
  const head = results.find((r) => r.ok)!;
  const summary = `${results.length - bad.length}/${results.length} endpoint(s) OK · block ${head.blockNumber} · ${head.latencyMs} ms`;
  if (bad.length)
    return {
      kind: "warn",
      detail: `${summary}; failing: ${bad.map((b) => b.url).join(", ")}`,
      fix: "Fix or remove the failing fallback endpoint(s)",
    };
  if (results.length === 1)
    return {
      kind: "warn",
      detail: `${summary}; no fallback endpoint`,
      fix: "Add a second provider for failover (REQ-BE-05)",
    };
  return { kind: "ok", detail: summary };
}

// ------------------------------------------------------------------ 5.1 tools

export const toolChecks: Check[] = [
  {
    id: "node",
    group: "tools",
    label: "Node.js",
    phase: 0,
    async run(ctx) {
      const v = process.versions.node;
      const wanted = readFileSync(join(ctx.repoRoot, ".nvmrc"), "utf8").trim();
      if (compareVersions(v, "22.12.0") < 0)
        return {
          kind: "invalid",
          detail: `${v} (end-of-life or too old; Vitest 5 needs ≥ 22.12)`,
          fix: "nvm install && nvm use",
        };
      if (v.split(".")[0] !== wanted.split(".")[0])
        return { kind: "warn", detail: `${v}, but .nvmrc pins ${wanted}`, fix: "nvm use" };
      return { kind: "ok", detail: v };
    },
  },
  {
    id: "pnpm",
    group: "tools",
    label: "pnpm",
    phase: 0,
    async run(ctx) {
      const pkg: unknown = JSON.parse(readFileSync(join(ctx.repoRoot, "package.json"), "utf8"));
      const pm =
        typeof pkg === "object" && pkg !== null && "packageManager" in pkg && typeof pkg.packageManager === "string"
          ? pkg.packageManager
          : "pnpm@?";
      const wanted = pm.split("@")[1] ?? "";
      const out = await ctx.exec("pnpm", ["-v"]);
      if (!out)
        return {
          kind: "missing",
          detail: "not installed",
          fix: "corepack enable && corepack prepare " + pm + " --activate",
        };
      const v = out.trim();
      if (v === wanted) return { kind: "ok", detail: v };
      return v.split(".")[0] === wanted.split(".")[0]
        ? { kind: "warn", detail: `${v}, packageManager pins ${wanted}`, fix: `corepack prepare ${pm} --activate` }
        : { kind: "invalid", detail: `${v}, packageManager pins ${wanted}`, fix: `corepack prepare ${pm} --activate` };
    },
  },
  toolCheck({ id: "git", label: "git", cmd: "git", min: "2.30", phase: 0, fix: "sudo apt install git" }),
  toolCheck({
    id: "forge",
    label: "Foundry · forge",
    cmd: "forge",
    min: "1.0",
    phase: 1,
    fix: "curl -L https://foundry.paradigm.xyz | bash && foundryup",
  }),
  toolCheck({ id: "anvil", label: "Foundry · anvil", cmd: "anvil", min: "1.0", phase: 1, fix: "foundryup" }),
  toolCheck({ id: "cast", label: "Foundry · cast", cmd: "cast", min: "1.0", phase: 1, fix: "foundryup" }),
  toolCheck({
    id: "psql",
    label: "PostgreSQL client",
    cmd: "psql",
    min: "14",
    phase: 1,
    fix: "sudo apt install postgresql-client",
  }),
  toolCheck({
    id: "redis-cli",
    label: "Redis client",
    cmd: "redis-cli",
    min: "6",
    phase: 1,
    fix: "sudo apt install redis-tools",
  }),
  toolCheck({
    id: "slither",
    label: "Slither (static analysis)",
    cmd: "slither",
    min: "0.10",
    phase: 4,
    fix: "pipx install slither-analyzer   (or: pip3 install --user slither-analyzer)",
  }),
  toolCheck({
    id: "docker",
    label: "Docker",
    cmd: "docker",
    min: "24",
    phase: 8,
    fix: "https://docs.docker.com/engine/install/",
  }),
  toolCheck({
    id: "chrome",
    label: "Chrome (diagram export)",
    cmd: "google-chrome",
    min: "100",
    phase: 0,
    optional: true,
    fix: "Only needed for ./scripts/render-diagrams.sh",
  }),
];

// ------------------------------------------------------------------ local services

export const serviceChecks: Check[] = [
  {
    id: "env-file",
    group: "services",
    label: ".env valid",
    phase: 1,
    async run(ctx) {
      const parsed = envSchema.safeParse(ctx.env);
      const issues = [
        ...(parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`)),
        ...validateDynamicEnv(ctx.env),
      ];
      if (!issues.length) return { kind: "ok", detail: "schema OK" };
      return { kind: "invalid", detail: issues.join("; "), fix: "Fix .env (see docs/setup/environment.md)" };
    },
  },
  {
    id: "env-unknown-keys",
    group: "services",
    label: ".env has no unknown keys",
    phase: 1,
    async run(ctx) {
      const file = join(ctx.repoRoot, ".env");
      if (!existsSync(file))
        return { kind: "missing", detail: ".env not found", fix: "cp .env.example .env && chmod 600 .env" };
      const unknown = unknownEnvKeys(readFileSync(file, "utf8"));
      if (!unknown.length) return { kind: "ok", detail: "all keys recognized" };
      return {
        kind: "warn",
        detail: unknown.map((u) => (u.suggestion ? `${u.key} (did you mean ${u.suggestion}?)` : u.key)).join(", "),
        fix: "Unknown keys are ignored. Fix typos or remove them (docs/setup/environment.md)",
      };
    },
  },
  {
    id: "postgres",
    group: "services",
    label: "PostgreSQL (DATABASE_URL)",
    phase: 1,
    async run(ctx) {
      const r = await probePostgres(ctx.env.DATABASE_URL);
      if (r.ok) return { kind: "ok", detail: `connected · ${r.latencyMs} ms` };
      if (!ctx.env.DATABASE_URL)
        return { kind: "missing", detail: "DATABASE_URL not set", fix: "cp .env.example .env" };
      const auth = /password authentication|role .* does not exist|database .* does not exist/.test(r.error ?? "");
      return {
        kind: "invalid",
        detail: r.error ?? "failed",
        fix: auth ? "README.md → Local setup step 2 (create role + database)" : "Is PostgreSQL running? `pg_isready`",
      };
    },
  },
  {
    id: "redis",
    group: "services",
    label: "Redis (REDIS_URL)",
    phase: 1,
    async run(ctx) {
      const r = await probeRedis(ctx.env.REDIS_URL ?? "redis://127.0.0.1:6379");
      return r.ok
        ? { kind: "ok", detail: `PONG · ${r.latencyMs} ms` }
        : { kind: "invalid", detail: r.error ?? "failed", fix: "sudo systemctl start redis-server" };
    },
  },
  {
    id: "anvil-node",
    group: "services",
    label: "Local chain (LOCAL_RPC_URL)",
    phase: 1,
    optional: true,
    async run(ctx) {
      const url = ctx.env.LOCAL_RPC_URL;
      if (!url) return { kind: "missing", detail: "LOCAL_RPC_URL not set" };
      const r = await probeRpc(url, 31337, 1_500);
      return r.ok
        ? { kind: "ok", detail: `chainId 31337 · block ${r.blockNumber}` }
        : { kind: "missing", detail: `not running (${r.error})`, fix: "pnpm anvil" };
    },
  },
];

// ------------------------------------------------------------------ 5.2 credentials

export const credentialChecks: Check[] = [
  {
    id: "rpc-ethereum",
    group: "credentials",
    label: "RPC · Ethereum (RPC_URLS_1)",
    phase: 2,
    network: true,
    run: (ctx) => checkRpcList(ctx, 1),
  },
  {
    id: "rpc-l2",
    group: "credentials",
    label: "RPC · first L2 (RPC_URLS_42161 / _8453)",
    phase: 2,
    network: true,
    async run(ctx) {
      const configured = [42161, 8453].filter((id) => rpcUrlsFor(id, ctx.env).length);
      if (!configured.length)
        return {
          kind: "missing",
          detail: "neither Arbitrum nor Base configured (ADR-006)",
          fix: `${DOC}#1-rpc-provider`,
        };
      const outs = await Promise.all(configured.map((id) => checkRpcList(ctx, id).then((o) => ({ id, o }))));
      const worst = outs.find((x) => x.o.kind === "invalid") ?? outs.find((x) => x.o.kind === "warn") ?? outs[0]!;
      return { ...worst.o, detail: outs.map((x) => `${x.id}: ${x.o.detail}`).join(" | ") };
    },
  },
  {
    id: "fork-archive",
    group: "credentials",
    label: "Archive RPC for fork tests (FORK_RPC_URL)",
    phase: 2,
    network: true,
    async run(ctx) {
      const url = ctx.env.FORK_RPC_URL;
      const block = ctx.env.FORK_BLOCK_NUMBER;
      if (!url) return { kind: "missing", detail: "FORK_RPC_URL not set", fix: `${DOC}#2-archive-rpc` };
      if (!block)
        return {
          kind: "missing",
          detail: "FORK_BLOCK_NUMBER not set (tests must pin a block)",
          fix: "Pick a recent mainnet block and set FORK_BLOCK_NUMBER",
        };
      if (ctx.offline) return { kind: "ok", detail: "set (not verified: --offline)" };
      const head = await probeRpc(url, 1);
      if (!head.ok)
        return {
          kind: "invalid",
          detail: `${head.url}: ${head.error}`,
          fix: "FORK_RPC_URL must be an Ethereum mainnet endpoint",
        };
      const pinned = BigInt(block);
      if (pinned > BigInt(head.blockNumber!))
        return { kind: "invalid", detail: `FORK_BLOCK_NUMBER ${block} is in the future (head ${head.blockNumber})` };
      // A full (non-archive) node only keeps ~128 recent states: reading old state proves archive access.
      const client = createPublicClient({ transport: http(url, { timeout: 5_000, retryCount: 0 }) });
      try {
        await client.getBalance({ address: zeroAddress, blockNumber: pinned });
        return { kind: "ok", detail: `${redactUrl(url)} · archive state at block ${block} readable` };
      } catch (err) {
        return {
          kind: "invalid",
          detail: `cannot read state at block ${block}: not an archive node (${errorText(err)})`,
          fix: "Enable archive access on your provider plan",
        };
      }
    },
  },
  {
    id: "price-feed",
    group: "credentials",
    label: "Price data fallback (COINGECKO_API_KEY)",
    phase: 3,
    optional: true,
    async run(ctx) {
      return ctx.env.COINGECKO_API_KEY
        ? { kind: "ok", detail: "CoinGecko key set (fallback only; execution uses on-chain prices)" }
        : { kind: "missing", detail: "no off-chain key; on-chain Chainlink feeds need only the RPC" };
    },
  },
  {
    id: "private-relay",
    group: "credentials",
    label: "Private relay (PRIVATE_RELAY_URL_1)",
    phase: 5,
    network: true,
    async run(ctx) {
      const url = privateRelayUrlFor(1, ctx.env);
      if (!url)
        return { kind: "missing", detail: "PRIVATE_RELAY_URL_1 not set (ADR-013)", fix: `${DOC}#4-private-relay` };
      if (ctx.offline) return { kind: "ok", detail: `${redactUrl(url)} set (not verified: --offline)` };
      const r = await probeRpc(url, 1);
      // Some relays don't serve reads; that alone isn't proof of misconfiguration.
      return r.ok
        ? { kind: "ok", detail: `${r.url} · chainId 1` }
        : {
            kind: "warn",
            detail: `${r.url}: could not verify (${r.error})`,
            fix: "Confirm the URL with the relay's docs",
          };
    },
  },
  {
    id: "walletconnect",
    group: "credentials",
    label: "WalletConnect / Reown project ID",
    phase: 6,
    async run(ctx) {
      const id = ctx.env.VITE_WALLETCONNECT_PROJECT_ID?.trim();
      if (!id)
        return {
          kind: "missing",
          detail: "VITE_WALLETCONNECT_PROJECT_ID not set",
          fix: `${DOC}#3-walletconnect-project-id`,
        };
      return /^[0-9a-f]{32}$/.test(id)
        ? { kind: "ok", detail: `set (${id.slice(0, 4)}…)` }
        : { kind: "invalid", detail: "not a 32-char hex project id", fix: `${DOC}#3-walletconnect-project-id` };
    },
  },
  {
    id: "etherscan",
    group: "credentials",
    label: "Etherscan API key (contract verification)",
    phase: 8,
    async run(ctx) {
      const k = ctx.env.ETHERSCAN_API_KEY;
      if (!k) return { kind: "missing", detail: "ETHERSCAN_API_KEY not set", fix: `${DOC}#5-etherscan-api-key` };
      return /^[A-Za-z0-9]{20,}$/.test(k)
        ? { kind: "ok", detail: `set (${k.slice(0, 3)}…)` }
        : { kind: "invalid", detail: "unexpected format", fix: `${DOC}#5-etherscan-api-key` };
    },
  },
  {
    id: "sepolia-funds",
    group: "credentials",
    label: "Sepolia deployer funded (DEPLOYER_ADDRESS)",
    phase: 8,
    network: true,
    async run(ctx) {
      const url = rpcUrlsFor(11155111, ctx.env)[0];
      const addr = ctx.env.DEPLOYER_ADDRESS;
      if (!url || !addr)
        return {
          kind: "missing",
          detail: `${!url ? "RPC_URLS_11155111" : "DEPLOYER_ADDRESS"} not set`,
          fix: `${DOC}#6-testnet-eth`,
        };
      if (!isAddress(addr)) return { kind: "invalid", detail: "DEPLOYER_ADDRESS is not a valid address" };
      if (ctx.offline) return { kind: "ok", detail: "set (not verified: --offline)" };
      try {
        const client = createPublicClient({ transport: http(url, { timeout: 5_000, retryCount: 0 }) });
        const wei = await client.getBalance({ address: addr });
        return wei > 0n
          ? { kind: "ok", detail: `${formatEther(wei)} SepoliaETH` }
          : { kind: "invalid", detail: "balance is 0", fix: `${DOC}#6-testnet-eth` };
      } catch (err) {
        return { kind: "invalid", detail: errorText(err) };
      }
    },
  },
  {
    id: "secret-manager",
    group: "credentials",
    label: "Secret manager / KMS (OPERATOR_KMS_KEY_ID)",
    phase: 8,
    async run(ctx) {
      return ctx.env.OPERATOR_KMS_KEY_ID
        ? { kind: "ok", detail: "KMS key id set" }
        : { kind: "missing", detail: "OPERATOR_KMS_KEY_ID not set (ADR-010)", fix: `${DOC}#7-secret-manager` };
    },
  },
];

// ------------------------------------------------------------------ hygiene

export const hygieneChecks: Check[] = [
  {
    id: "env-perms",
    group: "hygiene",
    label: ".env not readable by other users",
    phase: 1,
    async run(ctx) {
      try {
        const mode = statSync(join(ctx.repoRoot, ".env")).mode;
        return (mode & 0o077) === 0
          ? { kind: "ok", detail: "mode 600" }
          : { kind: "warn", detail: `mode ${(mode & 0o777).toString(8)}`, fix: "chmod 600 .env" };
      } catch {
        return { kind: "missing", detail: ".env not found", fix: "cp .env.example .env && chmod 600 .env" };
      }
    },
  },
  {
    id: "env-ignored",
    group: "hygiene",
    label: ".env ignored by git",
    phase: 0,
    async run(ctx) {
      const out = await ctx.exec("git", ["-C", ctx.repoRoot, "check-ignore", ".env"]);
      return out?.trim() === ".env"
        ? { kind: "ok", detail: "yes" }
        : { kind: "invalid", detail: ".env is NOT git-ignored", fix: "Add .env to .gitignore (golden rule 4)" };
    },
  },
];

/** VITE_* values are compiled into the public browser bundle: no secrets allowed there. */
export function findLeakyViteVars(env: NodeJS.ProcessEnv): string[] {
  const secretish =
    /(alchemy\.com\/v2\/|infura\.io\/v3\/|quiknode\.pro\/|\/v2\/[A-Za-z0-9_-]{16,}|apikey=|api_key=|PRIVATE|SECRET|MNEMONIC)/i;
  return Object.entries(env)
    .filter(
      ([k, v]) =>
        k.startsWith("VITE_") &&
        (/(KEY|SECRET|PRIVATE|TOKEN|PASSWORD)/.test(k.replace("VITE_WALLETCONNECT_PROJECT_ID", "")) ||
          (v && secretish.test(v))),
    )
    .map(([k]) => k);
}

hygieneChecks.push({
  id: "vite-secrets",
  group: "hygiene",
  label: "No secrets in VITE_* (public bundle)",
  phase: 1,
  async run(ctx) {
    const leaky = findLeakyViteVars(ctx.env);
    return leaky.length
      ? {
          kind: "invalid",
          detail: `possible secret in ${leaky.join(", ")}`,
          fix: "Move it to a non-VITE_ variable; the browser must go through the API",
        }
      : { kind: "ok", detail: "none found" };
  },
});

export const allChecks: Check[] = [...toolChecks, ...serviceChecks, ...credentialChecks, ...hygieneChecks];
