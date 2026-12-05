import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Redis } from "ioredis";
import { Client as PgClient } from "pg";
import { startAnvil } from "./anvil.ts";
import { deployFixture } from "./fixture.ts";

/**
 * The E2E stack (P7.1), started by Playwright's global setup: anvil (chain 31338) + the deterministic DEX
 * fixture, a throwaway Postgres schema migrated and seeded with the registry, a dedicated Redis database,
 * then the real API, worker and dashboard as child processes. Postgres and Redis come from DATABASE_URL /
 * REDIS_URL (CI service containers, or your local servers). Logs go to e2e/.stack-logs/.
 */
export const PORTS = {
  anvil: Number(process.env["E2E_ANVIL_PORT"] ?? 8546),
  api: Number(process.env["E2E_API_PORT"] ?? 4100),
  web: Number(process.env["E2E_WEB_PORT"] ?? 5174),
};
export const URLS = {
  rpc: `http://127.0.0.1:${PORTS.anvil}`,
  api: `http://127.0.0.1:${PORTS.api}`,
  web: `http://127.0.0.1:${PORTS.web}`,
};
const ROOT = join(import.meta.dirname, "../..");
const SCHEMA = "e2e";
const REDIS_DB = "13";

export function stackEnv(): NodeJS.ProcessEnv {
  const db = process.env["DATABASE_URL"];
  const redis = process.env["REDIS_URL"];
  if (!db || !redis) throw new Error("E2E needs DATABASE_URL and REDIS_URL (Postgres + Redis)");
  const d = new URL(db);
  d.searchParams.set("schema", SCHEMA);
  const r = new URL(redis);
  r.pathname = `/${REDIS_DB}`;
  return {
    ...process.env,
    APP_ENV: "development",
    NODE_ENV: "development",
    LOG_LEVEL: process.env["LOG_LEVEL"] ?? "info",
    DEMO_MODE: "false",
    DATABASE_URL: d.toString(),
    REDIS_URL: r.toString(),
    API_HOST: "127.0.0.1",
    API_PORT: String(PORTS.api),
    SIWE_DOMAIN: `127.0.0.1:${PORTS.web}`,
    SIWE_URI: URLS.web,
    CORS_ORIGINS: URLS.web,
    RPC_URLS_31338: URLS.rpc,
    VITE_LOCALDEX_RPC_URL: URLS.rpc,
    VITE_CACHE_DIR: "node_modules/.vite-e2e", // never shares the optimizer cache with a running `pnpm dev`
  };
}

function service(name: string, cwd: string, args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const dir = join(ROOT, "e2e/.stack-logs");
  mkdirSync(dir, { recursive: true });
  const out = createWriteStream(join(dir, `${name}.log`), { flags: "a" }); // appended across restarts (drills)
  const p = spawn(args[0]!, args.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  p.stdout?.pipe(out);
  p.stderr?.pipe(out);
  return p;
}

async function waitFor(url: string, what: string, timeoutMs = 90_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- readiness poll
      const r = await fetch(url);
      if (r.status < 500 || r.status === 503) return;
    } catch {
      /* not up yet */
    }
    // oxlint-disable-next-line no-await-in-loop -- readiness poll
    await new Promise((res) => setTimeout(res, 300));
  }
  throw new Error(`${what} did not come up at ${url} (see e2e/.stack-logs/)`);
}

export type ServiceName = "api" | "worker" | "web";

export interface Stack {
  stop(): Promise<void>;
  /** Failure drills (P7.6): stop one service (SIGKILL = crash) and start it again with the same env. */
  kill(name: ServiceName, signal?: NodeJS.Signals): void;
  start(name: ServiceName): void;
  env: NodeJS.ProcessEnv;
}

export async function startStack(
  log: (m: string) => void = () => {},
  opts: { web?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<Stack> {
  const env = { ...stackEnv(), ...opts.env };
  const logs = join(ROOT, "e2e/.stack-logs");
  mkdirSync(logs, { recursive: true });
  for (const n of ["api", "worker", "web"]) writeFileSync(join(logs, `${n}.log`), ""); // fresh per run, appended across restarts
  const anvil = await startAnvil(PORTS.anvil);
  const running = new Map<ServiceName, ChildProcess>();
  const bin = (app: string, b: string) => join(ROOT, "apps", app, "node_modules/.bin", b);
  const specs: Record<ServiceName, { cwd: string; args: string[] }> = {
    api: { cwd: join(ROOT, "apps/api"), args: [bin("api", "tsx"), "src/index.ts"] },
    worker: { cwd: join(ROOT, "apps/worker"), args: [bin("worker", "tsx"), "src/index.ts"] },
    web: {
      cwd: join(ROOT, "apps/web"),
      args: [bin("web", "vite"), "--port", String(PORTS.web), "--strictPort", "--bypass-lock"],
    },
  };
  const start = (name: ServiceName) => running.set(name, service(name, specs[name].cwd, specs[name].args, env));
  const stopOne = (name: ServiceName, signal: NodeJS.Signals = "SIGTERM") => {
    const p = running.get(name);
    if (p) kill(p, signal);
    running.delete(name);
  };
  const stopAll = () => {
    for (const n of ["web", "worker", "api"] as const) stopOne(n);
    kill(anvil);
  };
  try {
    await deployFixture(URLS.rpc, log);

    // Fresh schema + registry seed (the same commands as a real install).
    const sql = new PgClient({ connectionString: env["DATABASE_URL"]!.replace(/[?&]schema=[^&]*/, "") });
    await sql.connect();
    await sql.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
    await sql.end();
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: join(ROOT, "packages/db"),
      env,
      stdio: "ignore",
    });
    execFileSync("pnpm", ["--silent", "--filter", "@arb/tools", "run", "seed"], { cwd: ROOT, env, stdio: "ignore" });
    const redis = new Redis(env["REDIS_URL"]!);
    await redis.flushdb();
    await redis.quit();
    log("database and redis ready");

    start("api");
    start("worker");
    if (opts.web !== false) start("web");
    await waitFor(`${URLS.api}/api/v1/health`, "API");
    if (opts.web !== false) await waitFor(URLS.web, "web");
    log(opts.web === false ? "api and worker started" : "api, worker and web started");
  } catch (e) {
    stopAll();
    throw e;
  }
  return { stop: async () => stopAll(), kill: stopOne, start, env };
}

function kill(p: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  try {
    if (p.pid) process.kill(-p.pid, signal); // the whole process group (tsx/vite children)
  } catch {
    p.kill(signal);
  }
}
