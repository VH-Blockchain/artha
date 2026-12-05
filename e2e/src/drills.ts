/* oxlint-disable no-console, no-await-in-loop -- CLI; drills are sequential by nature */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket, connect } from "node:net";
import { join } from "node:path";
import { Redis } from "ioredis";
import { createTestClient, getAddress, http, isHex, maxUint256, parseUnits } from "viem";
import { executorFactoryAbi } from "@arb/contracts-sdk";
import { attachTransaction, createDb, createTradeExecution, findOrCreateUserByWallet } from "@arb/db";
import { chainResolverFromEnv, simulateOpportunity } from "@arb/execution";
import { artifact, clients, PLAN, USER, WHALE } from "./fixture.ts";
import { PORTS, startStack, URLS } from "./stack.ts";

/**
 * P7.6 failure drills: `pnpm --filter @arb/e2e drills`. A dedicated stack on the fixture chain, with its own
 * Postgres and Redis containers (arb-drill-pg :55432, arb-drill-redis :56379; nothing else is touched) and a
 * TCP proxy in front of anvil so the RPC can be cut. Each drill records what was observed and how long
 * recovery took; results go to e2e/.stack-logs/drills.json (summarized in docs/failure-drills.md).
 */
const PG = { name: "arb-drill-pg", port: 55432 };
const RD = { name: "arb-drill-redis", port: 56379 };
const PROXY_PORT = 18547;
const sh = (cmd: string, args: string[]) => execFileSync(cmd, args, { stdio: "pipe" }).toString().trim();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── infrastructure ───────────────────────────────────────────────────────────────────────────────────────────
function containers() {
  sh("docker", ["rm", "-f", PG.name, RD.name]);
  // Throwaway local container credentials (like CI's service container), not a secret.
  sh("docker", [
    "run",
    "-d",
    "--name",
    PG.name,
    "-p",
    `127.0.0.1:${PG.port}:5432`,
    "-e",
    "POSTGRES_USER=arb",
    "-e",
    "POSTGRES_PASSWORD=arb",
    "-e",
    "POSTGRES_DB=arb",
    "postgres:16",
  ]);
  sh("docker", ["run", "-d", "--name", RD.name, "-p", `127.0.0.1:${RD.port}:6379`, "redis:7"]);
}

/** RPC proxy: `down()` drops every open connection and refuses new ones until `up()`. */
function rpcProxy(target: number) {
  const sockets = new Set<Socket>();
  let server: Server | null = null;
  const up = () =>
    new Promise<void>((res) => {
      server = createServer((client) => {
        const upstream = connect(target, "127.0.0.1");
        sockets.add(client).add(upstream);
        client.pipe(upstream).pipe(client);
        const close = () => {
          client.destroy();
          upstream.destroy();
          sockets.delete(client);
          sockets.delete(upstream);
        };
        client.on("error", close).on("close", close);
        upstream.on("error", close).on("close", close);
      }).listen(PROXY_PORT, "127.0.0.1", () => res());
    });
  const down = () =>
    new Promise<void>((res) => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      if (server) server.close(() => res());
      else res();
      server = null;
    });
  return { up, down };
}

async function until<T>(
  what: string,
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 120_000,
): Promise<{ value: T; ms: number }> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const v = await fn();
      if (v) return { value: v, ms: Date.now() - t0 };
    } catch {
      /* not yet */
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for: ${what}`);
}

async function health(): Promise<{ status: string; checks: Record<string, unknown> } | null> {
  const r = await fetch(`${URLS.api}/api/v1/health`).catch(() => null);
  if (!r) return null;
  const j: unknown = await r.json().catch(() => null);
  if (typeof j !== "object" || j === null || !("status" in j) || !("checks" in j)) return null;
  const { status, checks } = j;
  return typeof status === "string" && typeof checks === "object" && checks !== null
    ? { status, checks: Object.fromEntries(Object.entries(checks)) }
    : null;
}
const probeOk = (h: Awaited<ReturnType<typeof health>>, key: string) => {
  const c = h?.checks[key];
  return typeof c === "object" && c !== null && "ok" in c && c.ok === true;
};
const rpcOk = (h: Awaited<ReturnType<typeof health>>) => {
  const r = h?.checks["rpc"];
  return (
    Array.isArray(r) &&
    r.some(
      (x: unknown) =>
        typeof x === "object" && x !== null && "chainId" in x && x.chainId === 31338 && "ok" in x && x.ok === true,
    )
  );
};

async function freshOpportunity(afterBlock: bigint): Promise<{ id: string; blockNumber: bigint } | null> {
  const r = await fetch(`${URLS.api}/api/v1/opportunities?chainId=31338`);
  if (!r.ok) return null;
  const j: unknown = await r.json();
  const items = typeof j === "object" && j !== null && "items" in j && Array.isArray(j.items) ? j.items : [];
  for (const o of items) {
    if (
      typeof o === "object" &&
      o !== null &&
      "id" in o &&
      "blockNumber" in o &&
      "status" in o &&
      o.status === "ACTIVE"
    ) {
      const b = BigInt(String(o.blockNumber));
      if (b > afterBlock) return { id: String(o.id), blockNumber: b };
    }
  }
  return null;
}

// ── chain actions (direct to anvil, never through the proxy) ────────────────────────────────────────────────
const { publicClient, wallet, chain } = clients(URLS.rpc);
const testClient = createTestClient({ mode: "anvil", transport: http(URLS.rpc) });
const ERC20 = artifact("MockERC20").abi;
const ROUTER = artifact("MockV2Router").abi;
/** The whale sells WETH on SushiSwap: each swap widens the gap to Uniswap, so every drill gets a fresh opportunity. */
async function whaleSwap(): Promise<bigint> {
  const hash = await wallet.writeContract({
    abi: ROUTER,
    address: PLAN.sushiRouter,
    functionName: "swapExactTokensForTokens",
    args: [parseUnits("30", 18), 0n, [PLAN.weth, PLAN.usdc], WHALE, maxUint256],
    account: WHALE,
    chain,
  });
  return (await publicClient.waitForTransactionReceipt({ hash })).blockNumber;
}

interface DrillResult {
  drill: string;
  injected: string;
  duringOutage: string[];
  recovery: string[];
  recoveredMs: number;
  passed: boolean;
}
const results: DrillResult[] = [];

// ── main ─────────────────────────────────────────────────────────────────────────────────────────────────────
containers();
process.env["DATABASE_URL"] = `postgresql://arb:arb@127.0.0.1:${PG.port}/arb`;
process.env["REDIS_URL"] = `redis://127.0.0.1:${RD.port}`;
await until("postgres container", async () =>
  sh("docker", ["exec", PG.name, "pg_isready", "-U", "arb"]).includes("accepting"),
);
const proxy = rpcProxy(PORTS.anvil);
await proxy.up();
const stack = await startStack((m) => console.log(`[stack] ${m}`), {
  web: false,
  env: { RPC_URLS_31338: `http://127.0.0.1:${PROXY_PORT}`, LOG_LEVEL: process.env["LOG_LEVEL"] ?? "info" },
});
const out = join(import.meta.dirname, "../.stack-logs");
mkdirSync(out, { recursive: true });
try {
  for (const t of [PLAN.weth, PLAN.usdc]) {
    const h = await wallet.writeContract({
      abi: ERC20,
      address: t,
      functionName: "approve",
      args: [PLAN.sushiRouter, maxUint256],
      account: WHALE,
      chain,
    });
    await publicClient.waitForTransactionReceipt({ hash: h });
  }
  const b0 = await whaleSwap();
  const base = await until("baseline opportunity", () => freshOpportunity(b0 - 1n), 90_000);
  console.log(`baseline: opportunity in ${base.ms} ms`);

  // ── Drill 1: RPC outage mid-cycle ──
  {
    await proxy.down();
    const during: string[] = [];
    const swapBlock = await whaleSwap(); // the market moves while we're blind
    const down = await until("health shows RPC down", async () => !rpcOk(await health()), 60_000);
    during.push(`/health reported the RPC down after ${down.ms} ms (status ${(await health())?.status})`);
    await sleep(30_000);
    const apiUp = (await fetch(`${URLS.api}/api/v1/opportunities?chainId=31338`)).ok;
    during.push(`API kept serving cached data: GET /opportunities ${apiUp ? "200" : "failed"}`);
    await proxy.up();
    const t0 = Date.now();
    const rpcBack = await until("health shows RPC up", async () => rpcOk(await health()));
    const opp = await until("opportunity priced after the outage", () => freshOpportunity(swapBlock - 1n));
    results.push({
      drill: "RPC outage mid-cycle",
      injected: "TCP proxy in front of the RPC dropped every connection for 30 s while a whale moved the price",
      duringOutage: during,
      recovery: [
        `/health RPC ok ${rpcBack.ms} ms after restore`,
        `the swap made during the outage was detected ${Date.now() - t0} ms after restore (opportunity at block ${opp.value.blockNumber})`,
        "no process restarted",
      ],
      recoveredMs: Date.now() - t0,
      passed: true,
    });
  }

  // ── Drill 2: worker killed with a pending transaction ──
  {
    const env = stack.env;
    const db = createDb(env["DATABASE_URL"]!);
    const redis = new Redis(env["REDIS_URL"]!);
    // The user's executor (one-time), then a fresh opportunity.
    let h = await wallet.writeContract({
      abi: executorFactoryAbi,
      address: PLAN.executorFactory,
      functionName: "createExecutor",
      args: [],
      account: USER,
      chain,
    });
    await publicClient.waitForTransactionReceipt({ hash: h });
    const executor = (
      await publicClient.readContract({
        address: PLAN.executorFactory,
        abi: executorFactoryAbi,
        functionName: "executorsOf",
        args: [USER],
      })
    )[0]!;
    const b = await whaleSwap();
    const opp = await until("opportunity for the manual trade", () => freshOpportunity(b - 1n));
    // The manual path, exactly as the API runs it: simulate → PENDING_SIGNATURE trade → wallet sends → attach.
    const sim = await simulateOpportunity(
      { db, redis, chains: chainResolverFromEnv({ RPC_URLS_31338: URLS.rpc }) },
      {
        opportunityId: opp.value.id,
        userAddress: USER,
        fundingMode: "FLASH_BALANCER",
        maxSlippageBps: 50,
        executorAddress: executor,
      },
    );
    const r = sim.result.txRequest;
    if (!r || !isHex(r.data)) throw new Error("no tx request");
    const data = r.data;
    const user = await findOrCreateUserByWallet(db, USER);
    const trade = await createTradeExecution(db, {
      userId: user.id,
      opportunityId: opp.value.id,
      mode: "MANUAL",
      fundingMode: "FLASH_BALANCER",
      simulatedOut: sim.amountOut,
      simulatedProfit: sim.netProfit,
    });
    await testClient.setAutomine(false);
    await testClient.setIntervalMining({ interval: 0 }); // the tx stays pending
    h = await wallet.sendTransaction({
      account: USER,
      chain,
      to: getAddress(r.to),
      data,
      gas: BigInt(r.gas),
      maxFeePerGas: BigInt(r.maxFeePerGas),
      maxPriorityFeePerGas: BigInt(r.maxPriorityFeePerGas),
    });
    const tx = await publicClient.getTransaction({ hash: h });
    await attachTransaction(db, user.id, trade.id, {
      networkId: 31338,
      hash: h,
      from: tx.from,
      to: tx.to!,
      nonce: BigInt(tx.nonce),
      gasLimit: tx.gas,
      via: "PUBLIC",
    });
    const pendingStatus = (await db.tradeExecution.findUniqueOrThrow({ where: { id: trade.id } })).status;
    stack.kill("worker", "SIGKILL");
    await testClient.mine({ blocks: 3 });
    await testClient.setIntervalMining({ interval: 1 });
    const mined = await publicClient.getTransactionReceipt({ hash: h });
    const t0 = Date.now();
    stack.start("worker");
    const settled = await until("tracker settles the trade after restart", async () => {
      const e = await db.tradeExecution.findUniqueOrThrow({ where: { id: trade.id }, include: { profit: true } });
      return e.status === "CONFIRMED" && e.profit ? e : null;
    });
    results.push({
      drill: "Worker killed with a pending transaction",
      injected:
        "Mining paused, a real manual arbitrage sent and recorded (SUBMITTED / PENDING), worker SIGKILLed, the tx mined while the worker was down",
      duringOutage: [
        `trade ${pendingStatus} with a PENDING tx; receipt ${mined.status} in block ${mined.blockNumber} while no worker ran`,
      ],
      recovery: [
        `restarted worker's boot-time tracker run settled it ${settled.ms} ms after start: CONFIRMED with a REALIZED record (net ${settled.value.profit!.netProfit.toFixed()} wei)`,
      ], // float-ok: exact decimal string
      recoveredMs: Date.now() - t0,
      passed: settled.value.profit!.resultKind === "REALIZED",
    });
    await redis.quit();
    await db.$disconnect();
  }

  // ── Drill 3: Redis restart ──
  {
    const during: string[] = [];
    sh("docker", ["stop", "-t", "5", RD.name]);
    const down = await until("health shows Redis down", async () => !probeOk(await health(), "redis"), 60_000);
    during.push(`/health reported Redis down after ${down.ms} ms`);
    const oppStill = await fetch(`${URLS.api}/api/v1/opportunities?chainId=31338`).then((x) => x.status);
    during.push(`GET /opportunities (Postgres-backed) returned ${oppStill}`);
    await sleep(10_000);
    sh("docker", ["start", RD.name]);
    const t0 = Date.now();
    const back = await until("health shows Redis up", async () => probeOk(await health(), "redis"));
    const b = await whaleSwap();
    const opp = await until("engine pipeline (BullMQ) produces again", () => freshOpportunity(b - 1n));
    results.push({
      drill: "Redis restart",
      injected:
        "Redis container stopped for 10 s, then started (data persisted by Redis's own RDB snapshot on shutdown)",
      duringOutage: during,
      recovery: [
        `/health Redis ok ${back.ms} ms after start`,
        `a new swap was detected ${Date.now() - t0} ms after start (queues reconnected by themselves)`,
        "no process restarted",
      ],
      recoveredMs: Date.now() - t0,
      passed: !!opp,
    });
  }

  // ── Drill 4: Postgres restart (failover window) ──
  {
    const during: string[] = [];
    sh("docker", ["stop", "-t", "5", PG.name]);
    const down = await until("health shows Postgres down", async () => !probeOk(await health(), "postgres"), 60_000);
    during.push(`/health reported Postgres down after ${down.ms} ms (status ${(await health())?.status})`);
    const s = await fetch(`${URLS.api}/api/v1/opportunities?chainId=31338`)
      .then((x) => x.status)
      .catch(() => 0);
    during.push(`GET /opportunities returned ${s} (the API process stayed up)`);
    const swapDuring = await whaleSwap(); // the engine can't persist this one yet
    await sleep(15_000);
    sh("docker", ["start", PG.name]);
    const t0 = Date.now();
    await until("postgres container ready", async () =>
      sh("docker", ["exec", PG.name, "pg_isready", "-U", "arb"]).includes("accepting"),
    );
    const back = await until("health shows Postgres up", async () => probeOk(await health(), "postgres"));
    const opp = await until("opportunity persisted after the outage", () => freshOpportunity(swapDuring - 1n));
    results.push({
      drill: "Postgres restart (failover window)",
      injected: "Postgres container stopped for 15 s while a whale moved the price, then started",
      duringOutage: during,
      recovery: [
        `/health Postgres ok ${back.ms} ms after the container was ready`,
        `the swap made during the outage was persisted and served ${Date.now() - t0} ms after start (pool reconnected; no restart)`,
      ],
      recoveredMs: Date.now() - t0,
      passed: !!opp,
    });
  }
} catch (e) {
  results.push({
    drill: "ABORTED",
    injected: "",
    duringOutage: [],
    recovery: [String(e)],
    recoveredMs: 0,
    passed: false,
  });
} finally {
  await stack.stop();
  await proxy.down();
  sh("docker", ["rm", "-f", PG.name, RD.name]);
  writeFileSync(join(out, "drills.json"), `${JSON.stringify(results, null, 2)}\n`);
  for (const r of results)
    console.log(
      `${r.passed ? "✓" : "✗"} ${r.drill}: recovered in ${r.recoveredMs} ms\n   ${[...r.duringOutage, ...r.recovery].join("\n   ")}`,
    );
  process.exit(results.every((r) => r.passed) && results.length === 4 ? 0 : 1);
}
