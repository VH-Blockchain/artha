/**
 * API integration tests (P5.1–P5.13) against real Postgres (throwaway schema, migrated from zero) and real
 * Redis (DB 15, flushed). Skipped without DATABASE_URL and REDIS_URL in the environment (CI sets both).
 * Chains are faked (ChainAccess) on top of the real Ethereum registry config, so simulation, encoding
 * and pricing run for real against deterministic pool states.
 */
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import { type Address, encodeAbiParameters, encodeFunctionResult, getAddress, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { getNetwork, loadEnv } from "@arb/config";
import { arbExecutorAbi } from "@arb/contracts-sdk";
import {
  createDb,
  createOpportunity,
  type Db,
  findUserIdByWallet,
  setUserRole,
  syncRegistry,
  upsertActiveOpportunity,
  upsertPools,
} from "@arb/db";
import {
  AdapterRegistry,
  type IDexAdapter,
  liquidityUsdOf,
  type PoolMeta,
  type PoolState,
  quoteState,
  sortTokens,
  spotPriceOf,
} from "@arb/dex-adapters";
import { buildApp } from "./app";
import { executionJobId, publishEvent, notify } from "@arb/execution";
import type { ChainAccess } from "@arb/execution";

const DB_URL = process.env["DATABASE_URL"];
const REDIS_URL = process.env["REDIS_URL"];
const schema = `api_${process.pid}_${Date.now().toString(36)}`;
const E18 = 10n ** 18n;
const E6 = 10n ** 6n;

const net = getNetwork(1);
const tok = (sym: string) => getAddress(net.tokens.find((t) => t.symbol === sym)!.address);
const WETH = tok("WETH");
const USDC = tok("USDC");
const USDT = tok("USDT");
const EXECUTOR = getAddress("0x00000000000000000000000000000000000E0E00");
const POOLS: Record<string, Address> = {
  usdcWeth: getAddress("0x0000000000000000000000000000000000000a01"),
  usdtWeth: getAddress("0x0000000000000000000000000000000000000a02"),
  usdcUsdt: getAddress("0x0000000000000000000000000000000000000a03"),
};

/** Pool states the fake chain serves: fair WETH pools; on USDC/USDT, USDT is 2% dear (so the stored route's last hop, USDT → USDC, profits). */
function stateOf(meta: PoolMeta, block: bigint): PoolState {
  const r: Record<string, [Address, bigint, Address, bigint]> = {
    [POOLS.usdcWeth!]: [USDC, 30_000_000n * E6, WETH, 10_000n * E18],
    [POOLS.usdtWeth!]: [USDT, 30_000_000n * E6, WETH, 10_000n * E18],
    [POOLS.usdcUsdt!]: [USDC, 5_100_000n * E6, USDT, 5_000_000n * E6],
  };
  const [a, ra, , rb] = r[meta.address]!;
  const aIs0 = meta.token0 === a;
  return { kind: "V2", pool: meta, blockNumber: block, reserve0: aIs0 ? ra : rb, reserve1: aIs0 ? rb : ra };
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

const poolRow = (address: Address, a: Address, b: Address) => {
  const [t0, t1] = sortTokens(a, b);
  return {
    dexKey: "uniswap-v2",
    address,
    token0: { address: t0, decimals: 0 },
    token1: { address: t1, decimals: 0 },
    feeBps: 30,
    poolType: "CONSTANT_PRODUCT" as const,
    isValidated: true,
  };
};

interface WsMsg {
  event: string;
  channel: string;
  data: Record<string, unknown>;
}

function isWsMsg(v: unknown): v is WsMsg {
  return typeof v === "object" && v !== null && "event" in v && typeof v.event === "string" && "channel" in v;
}

/** A WS client with an inbox: `next(pred)` resolves with the first matching message (3 s timeout). */
function connectWs(
  baseUrl: string,
  query = "",
): Promise<{ ws: WebSocket; next: (pred?: (m: WsMsg) => boolean) => Promise<WsMsg> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${baseUrl}/ws${query}`);
    const inbox: WsMsg[] = [];
    const waiters: Array<{ pred: (m: WsMsg) => boolean; res: (m: WsMsg) => void }> = [];
    ws.on("message", (raw) => {
      const text = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw).toString("utf8");
      const m: unknown = JSON.parse(text);
      if (!isWsMsg(m)) return;
      const w = waiters.findIndex((x) => x.pred(m));
      if (w >= 0) waiters.splice(w, 1)[0]!.res(m);
      else inbox.push(m);
    });
    ws.on("error", reject);
    ws.on("open", () =>
      resolve({
        ws,
        next: (pred = () => true) =>
          new Promise((res, rej) => {
            const i = inbox.findIndex((m) => pred(m));
            if (i >= 0) return res(inbox.splice(i, 1)[0]!);
            waiters.push({ pred, res });
            setTimeout(() => rej(new Error("ws timeout")), 3_000);
          }),
      }),
    );
  });
}

function fakeChain(owner: () => Address): ChainAccess {
  const adapter: IDexAdapter = {
    key: "uniswap-v2",
    type: "UNISWAP_V2",
    chainId: 1,
    discoverPools: async () => [],
    fetchState: async (pools, block) => pools.map((p) => stateOf(p, block)),
    quote: quoteState,
    spotPrice: spotPriceOf,
    feeBps: (p) => p.feeBps,
    liquidityUsd: liquidityUsdOf,
    encodeSwap: (h) => ({ adapterId: 1, data: encodeAbiParameters([{ type: "address" }], [h.pool.address]) }),
    estimateHopGas: () => 90_000n,
  };
  const client = {
    readContract: async ({ functionName }: { functionName: string }) =>
      functionName === "owner" ? owner() : 10n ** 30n,
    call: async () => ({
      data: encodeFunctionResult({ abi: arbExecutorAbi, functionName: "executeArb", result: [10_100n * E6, 90n * E6] }),
    }),
    estimateGas: async () => 300_000n,
    getBlock: async () => ({ number: 100n, timestamp: 1_800_000_000n }),
    getTransaction: async () => ({ from: owner(), to: EXECUTOR, nonce: 7, gas: 400_000n }),
    verifyMessage: async () => false,
  };
  return {
    chainId: 1,
    net,
    adapters: new AdapterRegistry().register(adapter),
    client: client as unknown as PublicClient, // oxlint-disable-line typescript/no-unsafe-type-assertion -- structural test double
    pin: async () => 100n,
    feeQuote: async () => ({
      blockNumber: 100n,
      baseFeePerGas: 10n ** 9n,
      maxPriorityFeePerGas: 10n ** 8n,
      maxFeePerGas: 3n * 10n ** 9n,
    }),
    l1DataFee: async () => 0n,
    confirmations: 1,
    flashProviders: async () => [{ key: "balancer-v2", feeWad: 0n, overheadGas: 100_000n }],
  };
}

describe.skipIf(!DB_URL || !REDIS_URL)("API integration (Postgres + Redis)", () => {
  let db: Db;
  let redis: Redis;
  let subscriber: Redis;
  let app: FastifyInstance;
  let baseUrl: string;
  const queued: Array<{ name: string; data: unknown; jobId: string }> = [];
  const alice = privateKeyToAccount(generatePrivateKey());
  const bob = privateKeyToAccount(generatePrivateKey());
  let currentOwner: Address = alice.address;
  let oppId = "";
  let demoId = "";

  const env = loadEnv(
    {
      APP_ENV: "test",
      NODE_ENV: "test",
      DATABASE_URL: DB_URL,
      REDIS_URL,
      SIWE_DOMAIN: "app.test",
      SIWE_URI: "https://app.test",
      JWT_SECRET: "x".repeat(48),
    },
    { dotenv: false },
  );

  async function login(account: PrivateKeyAccount) {
    const { nonce } = (await app.inject({ method: "GET", url: "/api/v1/auth/nonce" })).json();
    const message = createSiweMessage({
      address: account.address,
      chainId: 1,
      domain: "app.test",
      nonce,
      uri: "https://app.test/",
      version: "1",
      issuedAt: new Date(),
    });
    const signature = await account.signMessage({ message });
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/verify", payload: { message, signature } });
    expect(res.statusCode, res.body).toBe(200);
    const cookie = res.cookies.find((c) => c.name === "arb_rt")!;
    const body: { accessToken: string; user: { id: string; role: string; address: string } } = res.json();
    return { token: body.accessToken, cookie: cookie.value, message, signature, user: body.user };
  }

  beforeAll(async () => {
    const u = new URL(DB_URL!);
    u.searchParams.set("schema", schema);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: join(import.meta.dirname, "../../../packages/db"),
      env: { ...process.env, DATABASE_URL: u.toString() },
      stdio: "pipe",
    });
    db = createDb(DB_URL!, { schema, max: 4 });
    const r = new URL(REDIS_URL!);
    r.pathname = "/15";
    redis = new Redis(r.toString(), { maxRetriesPerRequest: 3 });
    await redis.flushdb();
    subscriber = redis.duplicate();

    // Registry + pools + one engine opportunity (USDC → WETH → USDT → USDC) + one demo row.
    await syncRegistry(db, [
      {
        chainId: 1,
        key: "ethereum",
        name: "Ethereum",
        nativeSymbol: "ETH",
        isActive: true,
        config: {},
        dexes: [{ key: "uniswap-v2", type: "UNISWAP_V2", factory: net.dexes[0]!.factory }],
        tokens: net.tokens.map((t) => ({
          symbol: t.symbol,
          address: t.address,
          decimals: t.decimals,
          allowlisted: true,
        })),
      },
    ]);
    await upsertPools(db, 1, [
      poolRow(POOLS.usdcWeth!, USDC, WETH),
      poolRow(POOLS.usdtWeth!, USDT, WETH),
      poolRow(POOLS.usdcUsdt!, USDC, USDT),
    ]);
    const ids = Object.fromEntries(
      (await db.pool.findMany({ select: { id: true, address: true } })).map((p) => [p.address, p.id]),
    );
    const tokenId = Object.fromEntries(
      (await db.token.findMany({ select: { id: true, address: true } })).map((t) => [t.address, t.id]),
    );
    const dexId = (await db.dex.findFirstOrThrow()).id;
    const hop = (p: Address, a: Address, b: Address) => ({
      poolId: ids[p.toLowerCase()]!,
      dexId,
      tokenInId: tokenId[a.toLowerCase()]!,
      tokenOutId: tokenId[b.toLowerCase()]!,
      amountIn: 1n,
      expectedOut: 1n,
      minOut: 1n,
      feeBps: 30,
    });
    const base = {
      networkId: 1,
      type: "TRIANGULAR" as const,
      startTokenId: tokenId[USDC.toLowerCase()]!,
      amountIn: 10_000n * E6,
      expectedOut: 10_150n * E6,
      grossProfit: 150n * E6,
      gasCostNative: 10n ** 15n,
      netProfit: 120n * E6,
      netProfitUsd: "120",
      profitBps: 120,
      slippageBps: 50,
      priceImpactBps: 10,
      riskScore: 20,
      breakdown: { netProfit: "120000000" },
      blockNumber: 99n,
      expiresAt: new Date(Date.now() + 3_600_000),
      routes: [hop(POOLS.usdcWeth!, USDC, WETH), hop(POOLS.usdtWeth!, WETH, USDT), hop(POOLS.usdcUsdt!, USDT, USDC)],
    };
    oppId = (await upsertActiveOpportunity(db, { ...base, routeKey: "k1", resultKind: "ESTIMATED", isDemo: false })).id;
    demoId = await createOpportunity(db, { ...base, netProfitUsd: "999", resultKind: "DEMO", isDemo: true });

    app = await buildApp({
      env,
      logger: process.env["API_TEST_LOG"] === "1",
      db,
      redis,
      subscriber,
      chains: (id) => (id === 1 ? fakeChain(() => currentOwner) : null),
      executionQueue: {
        add: async (name, data, opts) => (queued.push({ name, data, jobId: opts.jobId }), { id: opts.jobId }),
      },
      rateLimit: { max: 1_000, timeWindow: "1 minute" },
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    baseUrl = typeof addr === "object" && addr ? `127.0.0.1:${addr.port}` : "";
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    if (db) {
      await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await db.$disconnect();
    }
    if (redis) {
      await redis.flushdb();
      await Promise.allSettled([redis.quit(), subscriber.quit()]);
    }
  });

  describe("auth (P5.1)", () => {
    it("SIWE login issues a JWT + httpOnly refresh cookie; the signed message can't be replayed", async () => {
      const s = await login(alice);
      expect(s.user).toMatchObject({ role: "USER", address: alice.address.toLowerCase() });
      const me = await app.inject({ method: "GET", url: "/api/v1/auth/me", headers: auth(s.token) });
      expect(me.json()).toMatchObject({ via: "jwt", scopes: ["*"] });
      const replay = await app.inject({
        method: "POST",
        url: "/api/v1/auth/verify",
        payload: { message: s.message, signature: s.signature },
      });
      expect(replay.statusCode).toBe(401);
      expect(replay.json().error.code).toBe("SIWE_NONCE_INVALID");
    });

    it("refresh rotates the cookie; replaying an old one revokes the family", async () => {
      const s = await login(alice);
      const r1 = await app.inject({ method: "POST", url: "/api/v1/auth/refresh", cookies: { arb_rt: s.cookie } });
      expect(r1.statusCode).toBe(200);
      const next = r1.cookies.find((c) => c.name === "arb_rt")!;
      expect(next.httpOnly).toBe(true);
      expect(next.sameSite).toBe("Strict");
      expect(next.value).not.toBe(s.cookie);
      const reuse = await app.inject({ method: "POST", url: "/api/v1/auth/refresh", cookies: { arb_rt: s.cookie } });
      expect(reuse.json().error.code).toBe("REFRESH_REUSED");
      const dead = await app.inject({ method: "POST", url: "/api/v1/auth/refresh", cookies: { arb_rt: next.value } });
      expect(dead.statusCode).toBe(401);
      const out = await login(alice);
      await app.inject({ method: "POST", url: "/api/v1/auth/logout", cookies: { arb_rt: out.cookie } });
      expect(
        (await app.inject({ method: "POST", url: "/api/v1/auth/refresh", cookies: { arb_rt: out.cookie } })).statusCode,
      ).toBe(401);
    });
  });

  describe("API keys (P5.2) and RBAC (P5.3)", () => {
    it("key shown once, hashed at rest, scoped, session-only management, revocable", async () => {
      const s = await login(alice);
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/api-keys",
        headers: auth(s.token),
        payload: { name: "bot", scopes: ["read"] },
      });
      expect(created.statusCode).toBe(201);
      const { key, id } = created.json();
      expect(key).toMatch(/^arb_/);
      const row = await db.apiKey.findUniqueOrThrow({ where: { id } });
      expect(row.keyHash).not.toContain(key);
      expect(JSON.stringify(row)).not.toContain(key);

      const read = await app.inject({ method: "GET", url: "/api/v1/trades", headers: { "x-api-key": key } });
      expect(read.statusCode).toBe(200);
      const sim = await app.inject({
        method: "POST",
        url: `/api/v1/opportunities/${oppId}/simulate`,
        headers: { "x-api-key": key },
        payload: { fundingMode: "FLASH_BALANCER" },
      });
      expect(sim.json().error.code).toBe("INSUFFICIENT_SCOPE");
      const manage = await app.inject({ method: "GET", url: "/api/v1/api-keys", headers: { "x-api-key": key } });
      expect(manage.statusCode).toBe(403);
      const list = await app.inject({ method: "GET", url: "/api/v1/api-keys", headers: auth(s.token) });
      expect(list.json().items[0]).not.toHaveProperty("key");

      expect(
        (await app.inject({ method: "DELETE", url: `/api/v1/api-keys/${id}`, headers: auth(s.token) })).statusCode,
      ).toBe(200);
      expect(
        (await app.inject({ method: "GET", url: "/api/v1/trades", headers: { "x-api-key": key } })).statusCode,
      ).toBe(401);
      expect(
        (await app.inject({ method: "GET", url: "/api/v1/trades", headers: { "x-api-key": "arb_nope" } })).statusCode,
      ).toBe(401);
    });

    it("admin routes: 403 for users; admins manage allowlists, users and the global kill switch (audited)", async () => {
      const user = await login(bob);
      expect(
        (await app.inject({ method: "GET", url: "/api/v1/admin/kill-switch", headers: auth(user.token) })).statusCode,
      ).toBe(403);
      await setUserRole(db, (await findUserIdByWallet(db, bob.address))!, "ADMIN");
      const admin = await login(bob);
      const usdc = await db.token.findFirstOrThrow({ where: { address: USDC.toLowerCase() } });
      const allow = await app.inject({
        method: "PATCH",
        url: `/api/v1/admin/tokens/${usdc.id}`,
        headers: auth(admin.token),
        payload: { isAllowlisted: false },
      });
      expect(allow.json()).toEqual({ id: usdc.id, isAllowlisted: false });
      await app.inject({
        method: "PATCH",
        url: `/api/v1/admin/tokens/${usdc.id}`,
        headers: auth(admin.token),
        payload: { isAllowlisted: true },
      });
      const users = await app.inject({ method: "GET", url: "/api/v1/admin/users", headers: auth(admin.token) });
      expect(users.json().items.length).toBeGreaterThanOrEqual(2);
      const self = await app.inject({
        method: "PATCH",
        url: `/api/v1/admin/users/${admin.user.id}/role`,
        headers: auth(admin.token),
        payload: { role: "USER" },
      });
      expect(self.json().error.code).toBe("SELF_ROLE_CHANGE");
      await new Promise((r) => setTimeout(r, 50)); // audit writes are fire-and-forget
      const audit = await db.auditLog.findFirst({ where: { action: "PATCH /api/v1/admin/tokens/:id" } });
      expect(audit).toMatchObject({ actorType: "ADMIN", entity: "admin", entityId: usdc.id });
    });
  });

  describe("reference + opportunities (P5.4–P5.5)", () => {
    it("lists dexes, tokens and pools with cursor pagination and filters", async () => {
      const tokens = await app.inject({ method: "GET", url: "/api/v1/tokens?chainId=1&limit=2" });
      const page1 = tokens.json();
      expect(page1.items).toHaveLength(2);
      expect(page1.nextCursor).toBeTruthy();
      const page2 = (
        await app.inject({ method: "GET", url: `/api/v1/tokens?chainId=1&limit=2&cursor=${page1.nextCursor}` })
      ).json();
      expect(page2.items[0].id).not.toBe(page1.items[0].id);
      const pools = (await app.inject({ method: "GET", url: `/api/v1/pools?token=${WETH}` })).json();
      expect(pools.items).toHaveLength(2);
      expect((await app.inject({ method: "GET", url: "/api/v1/dexs?chainId=1" })).json().items[0].key).toBe(
        "uniswap-v2",
      );
      expect((await app.inject({ method: "GET", url: "/api/v1/pools?token=0x123" })).statusCode).toBe(400);
    });

    it("opportunities: filters, amounts as strings, demo rows hidden unless DEMO_MODE", async () => {
      const list = (
        await app.inject({ method: "GET", url: "/api/v1/opportunities?chainId=1&minProfitUsd=100" })
      ).json();
      expect(list.items.map((o: { id: string }) => o.id)).toEqual([oppId]);
      expect(list.items[0]).toMatchObject({
        amountIn: "10000000000",
        netProfitUsd: "120",
        isDemo: false,
        hops: 3,
        dexes: ["uniswap-v2"],
      });
      expect((await app.inject({ method: "GET", url: "/api/v1/opportunities?minProfitUsd=121" })).json().items).toEqual(
        [],
      );
      expect(
        (await app.inject({ method: "GET", url: `/api/v1/opportunities?token=${USDT}&dex=uniswap-v2` })).json().items,
      ).toHaveLength(1);
      const detail = (await app.inject({ method: "GET", url: `/api/v1/opportunities/${oppId}` })).json();
      expect(detail.route.map((h: { tokenIn: { symbol: string } }) => h.tokenIn.symbol)).toEqual([
        "USDC",
        "WETH",
        "USDT",
      ]);
      expect((await app.inject({ method: "GET", url: `/api/v1/opportunities/${demoId}` })).statusCode).toBe(404);
    });
  });

  describe("simulate + execute + trades (P5.6–P5.8)", () => {
    it("simulate re-runs exactly at the latest block and returns funding options and a ready-to-sign tx", async () => {
      const s = await login(alice);
      currentOwner = alice.address;
      const noExec = (
        await app.inject({
          method: "POST",
          url: `/api/v1/opportunities/${oppId}/simulate`,
          headers: auth(s.token),
          payload: { fundingMode: "FLASH_BALANCER" },
        })
      ).json();
      expect(noExec.resultKind).toBe("ESTIMATED");
      expect(noExec.txRequest).toBeNull();
      expect(noExec.fundingOptions.find((o: { mode: string }) => o.mode === "INTERNAL")).toMatchObject({
        available: false,
        reason: "NO_EXECUTOR",
      });
      expect(noExec.fundingOptions.find((o: { mode: string }) => o.mode === "FLASH_AAVE")).toMatchObject({
        available: false,
        reason: "PROVIDER_NOT_ON_NETWORK",
      });
      expect(BigInt(noExec.netProfit)).toBeGreaterThan(0n);

      const res = await app.inject({
        method: "POST",
        url: `/api/v1/opportunities/${oppId}/simulate`,
        headers: auth(s.token),
        payload: { fundingMode: "FLASH_BALANCER", executorAddress: EXECUTOR },
      });
      expect(res.statusCode, res.body).toBe(200);
      const sim = res.json();
      expect(sim).toMatchObject({
        resultKind: "SIMULATED",
        blockNumber: "100",
        onchain: { ok: true, amountOut: "10100000000", profit: "90000000" },
      });
      expect(sim.txRequest).toMatchObject({
        chainId: 1,
        to: EXECUTOR,
        value: "0",
        gas: "360000",
        maxFeePerGas: "3000000000",
      });
      expect(sim.txRequest.data).toMatch(/^0x/);
      // P7.4: chain time of the head block + 2 Ethereum blocks (24 s) + the 60 s wallet signing window.
      expect(sim.deadline).toBe(String(1_800_000_000n + 24n + 60n));
      expect(sim.fundingOptions.find((o: { mode: string }) => o.mode === "FLASH_BALANCER")).toMatchObject({
        available: true,
        fee: "0",
        gasOverhead: "100000",
      });

      currentOwner = bob.address; // the executor isn't Alice's
      const foreign = await app.inject({
        method: "POST",
        url: `/api/v1/opportunities/${oppId}/simulate`,
        headers: auth(s.token),
        payload: { fundingMode: "FLASH_BALANCER", executorAddress: EXECUTOR },
      });
      expect(foreign.statusCode).toBe(403);
      currentOwner = alice.address;
      const demo = await app.inject({
        method: "POST",
        url: `/api/v1/opportunities/${demoId}/simulate`,
        headers: auth(s.token),
        payload: { fundingMode: "FLASH_BALANCER" },
      });
      expect(demo.json().error.code).toBe("DEMO_NOT_EXECUTABLE");
    });

    it("manual execute records PENDING_SIGNATURE; PATCH attaches the hash (verified on-chain) and pushes a WS update", async () => {
      const s = await login(alice);
      currentOwner = alice.address;
      const ex = await app.inject({
        method: "POST",
        url: "/api/v1/arbitrage/execute",
        headers: auth(s.token),
        payload: { opportunityId: oppId, mode: "MANUAL", fundingMode: "FLASH_BALANCER", executorAddress: EXECUTOR },
      });
      expect(ex.statusCode, ex.body).toBe(200);
      const { trade, txRequest } = ex.json();
      expect(trade).toMatchObject({ status: "PENDING_SIGNATURE", mode: "MANUAL", simulatedOut: "10100000000" });
      expect(txRequest.to).toBe(EXECUTOR);

      const hash = `0x${"ab".repeat(32)}`;
      const patched = await app.inject({
        method: "PATCH",
        url: `/api/v1/trades/${trade.id}`,
        headers: auth(s.token),
        payload: { txHash: hash },
      });
      expect(patched.statusCode, patched.body).toBe(200);
      expect(patched.json()).toMatchObject({ status: "SUBMITTED", transactions: [{ hash, status: "PENDING" }] });
      const again = await app.inject({
        method: "PATCH",
        url: `/api/v1/trades/${trade.id}`,
        headers: auth(s.token),
        payload: { txHash: hash },
      });
      expect(again.json().error.code).toBe("TRADE_NOT_PENDING");
      const list = (
        await app.inject({ method: "GET", url: "/api/v1/trades?status=SUBMITTED", headers: auth(s.token) })
      ).json();
      expect(list.items.map((t: { id: string }) => t.id)).toContain(trade.id);
      const other = await login(bob);
      expect(
        (await app.inject({ method: "GET", url: `/api/v1/trades/${trade.id}`, headers: auth(other.token) })).statusCode,
      ).toBe(404);
    });
  });

  describe("strategies + automated execution + kill switches (P5.7, P5.9)", () => {
    const automated = {
      name: "bot",
      mode: "AUTOMATED",
      config: {
        minNetProfitUsd: "50",
        maxTradeSize: "100000000000",
        maxGasPriceWei: "100000000000",
        maxGasSpendDaily: "1000000000000000000",
        maxSlippageBps: 50,
        dailySpendLimitUsd: "1000",
        allowedTokens: [USDC, WETH, USDT],
        allowedDexes: ["uniswap-v2"],
        allowedNetworks: [1],
        useFlashLoan: true,
      },
    };

    it("AUTOMATED needs every limit; PATCH versions the config; start needs an executor; stop always works", async () => {
      const s = await login(alice);
      const missing = await app.inject({
        method: "POST",
        url: "/api/v1/strategies",
        headers: auth(s.token),
        payload: { ...automated, config: { minNetProfitUsd: "1" } },
      });
      expect(missing.statusCode).toBe(400);
      const manual = await app.inject({
        method: "POST",
        url: "/api/v1/strategies",
        headers: auth(s.token),
        payload: { name: "m", mode: "MANUAL" },
      });
      expect(manual.statusCode).toBe(201);
      const created = (
        await app.inject({ method: "POST", url: "/api/v1/strategies", headers: auth(s.token), payload: automated })
      ).json();
      expect(created).toMatchObject({ status: "PAUSED", version: 1, config: { maxTradeSize: "100000000000" } });
      const noExec = await app.inject({
        method: "POST",
        url: `/api/v1/strategies/${created.id}/start`,
        headers: auth(s.token),
      });
      expect(noExec.json().error.code).toBe("NO_EXECUTOR");
      const v2 = (
        await app.inject({
          method: "PATCH",
          url: `/api/v1/strategies/${created.id}`,
          headers: auth(s.token),
          payload: { executorAddress: EXECUTOR, config: { minNetProfitUsd: "100" } },
        })
      ).json();
      expect(v2).toMatchObject({
        version: 2,
        executorAddress: EXECUTOR.toLowerCase(),
        config: { minNetProfitUsd: "100", maxSlippageBps: 50 },
      });
      expect(
        (
          await app.inject({ method: "POST", url: `/api/v1/strategies/${created.id}/start`, headers: auth(s.token) })
        ).json().status,
      ).toBe("ACTIVE");
      expect(
        (
          await app.inject({ method: "POST", url: `/api/v1/strategies/${created.id}/stop`, headers: auth(s.token) })
        ).json().status,
      ).toBe("STOPPED");
      const all = (await app.inject({ method: "GET", url: "/api/v1/strategies", headers: auth(s.token) })).json();
      expect(all.items).toHaveLength(2);
    });

    it("automated execute: queued idempotently when limits allow; refused by limits and by kill switches", async () => {
      const s = await login(alice);
      const st = (
        await app.inject({
          method: "POST",
          url: "/api/v1/strategies",
          headers: auth(s.token),
          payload: { ...automated, executorAddress: EXECUTOR },
        })
      ).json();
      const body = { opportunityId: oppId, mode: "AUTOMATED", fundingMode: "FLASH_BALANCER", strategyId: st.id };
      const paused = await app.inject({
        method: "POST",
        url: "/api/v1/arbitrage/execute",
        headers: auth(s.token),
        payload: body,
      });
      expect(paused.json().error.code).toBe("RISK_STRATEGY_NOT_ACTIVE");
      await app.inject({ method: "POST", url: `/api/v1/strategies/${st.id}/start`, headers: auth(s.token) });
      const ok = await app.inject({
        method: "POST",
        url: "/api/v1/arbitrage/execute",
        headers: auth(s.token),
        payload: body,
      });
      expect(ok.statusCode, ok.body).toBe(202);
      expect(ok.json()).toEqual({ kind: "queued", jobId: executionJobId(oppId, st.id) });
      expect(queued.at(-1)).toMatchObject({
        jobId: executionJobId(oppId, st.id),
        data: { opportunityId: oppId, strategyId: st.id },
      });
      const user = await app.inject({
        method: "POST",
        url: "/api/v1/arbitrage/execute",
        headers: auth(s.token),
        payload: { ...body, fundingMode: "USER" },
      });
      expect(user.json().error.code).toBe("MODE_NOT_ALLOWED");
      await app.inject({
        method: "PATCH",
        url: `/api/v1/strategies/${st.id}`,
        headers: auth(s.token),
        payload: { config: { minNetProfitUsd: "500" } },
      });
      expect(
        (
          await app.inject({ method: "POST", url: "/api/v1/arbitrage/execute", headers: auth(s.token), payload: body })
        ).json().error.code,
      ).toBe("RISK_BELOW_MIN_PROFIT");

      // Global kill switch (admin): automated execution and starts refused.
      const admin = await login(bob);
      const ks = await app.inject({
        method: "POST",
        url: "/api/v1/admin/kill-switch",
        headers: auth(admin.token),
        payload: { enabled: true, reason: "incident drill" },
      });
      expect(ks.json()).toMatchObject({ enabled: true, reason: "incident drill" });
      expect(
        (
          await app.inject({ method: "POST", url: "/api/v1/arbitrage/execute", headers: auth(s.token), payload: body })
        ).json().error.code,
      ).toBe("KILL_SWITCH");
      await app.inject({
        method: "POST",
        url: "/api/v1/admin/kill-switch",
        headers: auth(admin.token),
        payload: { enabled: false, reason: "drill over" },
      });

      // User kill switch: stops every strategy.
      const mine = await app.inject({
        method: "POST",
        url: "/api/v1/me/kill-switch",
        headers: auth(s.token),
        payload: { enabled: true, reason: "going offline" },
      });
      expect(mine.json().enabled).toBe(true);
      expect(
        await db.tradingStrategy.count({
          where: { status: "ACTIVE", user: { wallets: { some: { address: alice.address.toLowerCase() } } } },
        }),
      ).toBe(0);
      expect(
        (await app.inject({ method: "POST", url: `/api/v1/strategies/${st.id}/start`, headers: auth(s.token) })).json()
          .error.code,
      ).toBe("USER_KILL_SWITCH");
      await app.inject({
        method: "POST",
        url: "/api/v1/me/kill-switch",
        headers: auth(s.token),
        payload: { enabled: false, reason: "back" },
      });
    });
  });

  describe("analytics + notifications (P5.10–P5.11)", () => {
    it("aggregates REALIZED profit only", async () => {
      const s = await login(alice);
      const trade = await db.tradeExecution.findFirstOrThrow({ where: { userId: s.user.id } });
      await db.tradeExecution.update({ where: { id: trade.id }, data: { status: "CONFIRMED" } });
      await db.profitRecord.create({
        data: {
          executionId: trade.id,
          resultKind: "REALIZED",
          amountIn: "1",
          amountOut: "2",
          gasCostNative: "1",
          gasCostUsd: "1.5",
          netProfit: "1",
          netProfitUsd: "42.25",
          priceSource: "test",
        },
      });
      const a = (
        await app.inject({ method: "GET", url: "/api/v1/analytics?period=day", headers: auth(s.token) })
      ).json();
      expect(a).toMatchObject({
        resultKind: "REALIZED",
        totals: { netProfitUsd: "42.25", gasCostUsd: "1.5", confirmed: 1, successRate: 1 },
      });
      expect(a.buckets).toHaveLength(1);
      expect(a.byDex).toEqual([{ dex: "uniswap-v2", trades: 1, netProfitUsd: "42.25" }]);
    });

    it("stores notifications, pushes them, lists and marks read", async () => {
      const s = await login(alice);
      await notify(db, redis, s.user.id, "trade.confirmed", { tradeId: "t1" });
      const list = (
        await app.inject({ method: "GET", url: "/api/v1/notifications?unread=true", headers: auth(s.token) })
      ).json();
      expect(list.items[0]).toMatchObject({ type: "trade.confirmed", readAt: null });
      expect(
        (
          await app.inject({ method: "POST", url: "/api/v1/notifications/read", headers: auth(s.token), payload: {} })
        ).json().updated,
      ).toBeGreaterThanOrEqual(1);
      expect(
        (await app.inject({ method: "GET", url: "/api/v1/notifications?unread=true", headers: auth(s.token) })).json()
          .items,
      ).toEqual([]);
    });
  });

  describe("rate limiting (P5.12)", () => {
    it("returns 429 with the uniform error once the per-route limit is hit", async () => {
      let last = 0;
      for (let i = 0; i < 31; i++) {
        // oxlint-disable-next-line no-await-in-loop -- sequential requests against one limit
        last = (await app.inject({ method: "GET", url: "/api/v1/auth/nonce", remoteAddress: "10.9.9.9" })).statusCode;
      }
      expect(last).toBe(429);
      const res = await app.inject({ method: "GET", url: "/api/v1/auth/nonce", remoteAddress: "10.9.9.9" });
      expect(res.json().error).toMatchObject({ code: "RATE_LIMITED", requestId: expect.any(String) });
      expect(
        (await app.inject({ method: "GET", url: "/api/v1/auth/nonce", remoteAddress: "10.9.9.10" })).statusCode,
      ).toBe(200);
    });
  });

  describe("WebSocket /ws (P5.13)", () => {
    it("anonymous sockets get public channels only; JWT sockets get their own private channels", async () => {
      const anon = await connectWs(baseUrl);
      expect((await anon.next()).event).toBe("welcome");
      anon.ws.send(JSON.stringify({ op: "subscribe", channels: ["opportunities:1", "system"] }));
      expect((await anon.next()).data).toEqual({ channel: "opportunities:1" });
      expect((await anon.next()).data).toEqual({ channel: "system" });
      const s = await login(alice);
      anon.ws.send(JSON.stringify({ op: "subscribe", channel: `executions:${s.user.id}` }));
      expect((await anon.next()).data).toMatchObject({ code: "FORBIDDEN_CHANNEL" });

      const authed = await connectWs(baseUrl, `?access_token=${s.token}`);
      expect((await authed.next()).data).toMatchObject({ authenticated: true, userId: s.user.id });
      authed.ws.send(JSON.stringify({ op: "subscribe", channel: `executions:${s.user.id}` }));
      expect((await authed.next()).event).toBe("subscribed");
      const other = await login(bob);
      authed.ws.send(JSON.stringify({ op: "subscribe", channel: `executions:${other.user.id}` }));
      expect((await authed.next()).data).toMatchObject({ code: "FORBIDDEN_CHANNEL" });

      // Redis fan-out (any replica / worker publishes ws:{channel}).
      await publishEvent(redis, `executions:${s.user.id}`, "execution.update", { id: "t1", status: "CONFIRMED" });
      expect(await authed.next((m) => m.event === "execution.update")).toMatchObject({
        channel: `executions:${s.user.id}`,
        data: { status: "CONFIRMED" },
      });
      await publishEvent(redis, "system", "kill_switch", { enabled: true });
      expect(await anon.next((m) => m.event === "kill_switch")).toMatchObject({ channel: "system" });

      // Engine output opps:{chainId} → opportunity.new with a DB summary; expired ids → opportunity.expired.
      await redis.publish(
        "opps:1",
        JSON.stringify({ blockNumber: "100", upserted: [oppId], created: [oppId], expired: ["gone"] }),
      );
      expect(await anon.next((m) => m.event === "opportunity.new")).toMatchObject({
        data: { id: oppId, netProfitUsd: "120" },
      });
      expect(await anon.next((m) => m.event === "opportunity.expired")).toMatchObject({ data: { id: "gone" } });

      anon.ws.send("not json");
      expect((await anon.next((m) => m.event === "error")).data).toMatchObject({ code: "BAD_MESSAGE" });
      anon.ws.send(JSON.stringify({ op: "ping" }));
      expect((await anon.next((m) => m.event === "pong")).event).toBe("pong");
      anon.ws.close();
      authed.ws.close();
    });

    it("closes with 4401 on an invalid token", async () => {
      const code = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`ws://${baseUrl}/ws?access_token=garbage`);
        ws.on("close", (c) => resolve(c));
      });
      expect(code).toBe(4401);
    });
  });
});
