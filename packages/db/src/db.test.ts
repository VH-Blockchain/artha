import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, type Db } from "./client";
import { toDbAmount, toDbUsd } from "./money";
import { recordAudit } from "./repositories/audit";
import {
  createOpportunity,
  expireOpportunities,
  expireStaleOpportunities,
  listOpportunities,
  upsertActiveOpportunity,
} from "./repositories/opportunities";
import { type RegistryNetworkInput, syncRegistry } from "./repositories/registry";
import {
  insertPoolSnapshots,
  listActivePools,
  tokenSafetyIndex,
  updateTokenRiskFlags,
  upsertPools,
} from "./repositories/pools";
import { findOrCreateUserByWallet } from "./repositories/users";
import { seedDemoOpportunities } from "./seed-demo";

/**
 * Integration tests against real Postgres (skipped without DATABASE_URL). Each run migrates a
 * fresh throwaway schema from zero, which is also the "migrate up on an empty DB" test.
 */
const url = process.env.DATABASE_URL;
const schema = `test_${process.pid}_${Date.now().toString(36)}`;

const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const WBTC = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599";
const eth = (over: Partial<RegistryNetworkInput> = {}): RegistryNetworkInput => ({
  chainId: 1,
  key: "ethereum",
  name: "Ethereum",
  nativeSymbol: "ETH",
  isActive: true,
  config: { test: true },
  dexes: [
    { key: "sushiswap-v2", type: "UNISWAP_V2", factory: "0xC0AEe478e3658e2610c5F7A4A2E1777cE9e4f2Ac" },
    { key: "uniswap-v2", type: "UNISWAP_V2", factory: "0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f" },
  ],
  tokens: [
    { symbol: "WETH", address: WETH, decimals: 18, allowlisted: true },
    { symbol: "USDC", address: USDC, decimals: 6, allowlisted: true },
    { symbol: "WBTC", address: WBTC, decimals: 8, allowlisted: true },
  ],
  ...over,
});

describe.skipIf(!url)("database (real Postgres, throwaway schema)", () => {
  let db: Db;

  beforeAll(() => {
    const u = new URL(url!);
    u.searchParams.set("schema", schema);
    execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: join(import.meta.dirname, ".."),
      env: { ...process.env, DATABASE_URL: u.toString() },
      stdio: "pipe",
    });
    db = createDb(url!, { schema, max: 2 });
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db.$disconnect();
  });

  it("migrates an empty schema up to the current model", async () => {
    const rows = await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*)::bigint AS n FROM information_schema.tables WHERE table_schema = ${schema}`;
    expect(rows[0]!.n).toBe(20n); // 19 models + _prisma_migrations
  });

  it("syncs the registry idempotently and deactivates removed DEXes", async () => {
    await syncRegistry(db, [eth()]);
    await syncRegistry(db, [eth()]);
    expect(await db.token.count({ where: { networkId: 1 } })).toBe(3);
    expect((await db.token.findFirstOrThrow({ where: { symbol: "WETH" } })).address).toBe(WETH.toLowerCase());
    await syncRegistry(db, [eth({ dexes: eth().dexes.slice(1) })]);
    const sushi = await db.dex.findUniqueOrThrow({ where: { networkId_key: { networkId: 1, key: "sushiswap-v2" } } });
    expect(sushi.isActive).toBe(false);
    await syncRegistry(db, [eth()]);
  });

  it("enforces lowercase addresses in the database itself", async () => {
    await expect(db.token.create({ data: { networkId: 1, address: WETH, symbol: "X", decimals: 18 } })).rejects.toThrow(
      /tokens_address_lowercase/,
    );
  });

  it("stores and reads opportunity amounts exactly, hiding demo rows by default", async () => {
    const r = await seedDemoOpportunities(db, 1);
    expect(r.opportunities).toBe(3);
    expect(await listOpportunities(db)).toHaveLength(0);
    const demo = await listOpportunities(db, { includeDemo: true });
    expect(demo).toHaveLength(3);
    expect(demo.every((o) => o.isDemo && o.resultKind === "DEMO")).toBe(true);
    expect(demo[0]!.netProfitUsd).toBe("29.7"); // ordered by USD desc
    expect(demo.at(-1)!.netProfit).toBe(-1_100_000_000_000_000n);
    expect(demo[1]!.routes.map((h) => h.hopIndex)).toEqual([0, 1, 2]);
  });

  it("refuses demo/result-kind mismatches (repository and CHECK constraint)", async () => {
    const [o] = await listOpportunities(db, { includeDemo: true, limit: 1 });
    const base = {
      networkId: 1,
      type: "SIMPLE" as const,
      startTokenId: o!.startTokenId,
      amountIn: 1n,
      expectedOut: 1n,
      grossProfit: 0n,
      gasCostNative: 0n,
      netProfit: 0n,
      profitBps: 0,
      slippageBps: 0,
      priceImpactBps: 0,
      riskScore: 0,
      breakdown: {},
      blockNumber: 1n,
      expiresAt: new Date(),
      routes: o!.routes,
    };
    await expect(createOpportunity(db, { ...base, resultKind: "ESTIMATED", isDemo: true })).rejects.toThrow(/isDemo/);
    await expect(
      db.arbitrageOpportunity.create({
        data: {
          ...base,
          routes: undefined,
          amountIn: toDbAmount(1n),
          expectedOut: toDbAmount(1n),
          grossProfit: toDbAmount(0n),
          gasCostNative: toDbAmount(0n),
          netProfit: toDbAmount(0n),
          resultKind: "REALIZED",
          isDemo: false,
        },
      }),
    ).rejects.toThrow(/arbitrage_opportunities_not_realized/);
  });

  it("expires stale opportunities", async () => {
    expect(await expireOpportunities(db, new Date(Date.now() + 2 * 60 * 60 * 1000))).toBe(3);
  });

  it("creates one user per wallet regardless of address case, and audits", async () => {
    const a = await findOrCreateUserByWallet(db, WETH);
    const b = await findOrCreateUserByWallet(db, WETH.toLowerCase());
    expect(b.id).toBe(a.id);
    await recordAudit(db, { actorType: "USER", actorUserId: a.id, action: "login", entity: "user", entityId: a.id });
    expect(await db.auditLog.count({ where: { actorUserId: a.id } })).toBe(1);
  });

  it("allows one current strategy configuration and only REALIZED profit records", async () => {
    const user = await findOrCreateUserByWallet(db, USDC);
    const s = await db.tradingStrategy.create({ data: { userId: user.id, name: "t", mode: "MANUAL" } });
    const cfg = (version: number) => ({
      strategyId: s.id,
      version,
      minNetProfitUsd: toDbUsd("1"),
      maxTradeSize: toDbAmount(10n ** 18n),
      maxGasPriceWei: toDbAmount(10n ** 9n),
      maxGasSpendDaily: toDbAmount(10n ** 16n),
      maxSlippageBps: 50,
      dailySpendLimitUsd: toDbUsd("100"),
      isCurrent: true,
    });
    await db.strategyConfiguration.create({ data: cfg(1) });
    await expect(db.strategyConfiguration.create({ data: cfg(2) })).rejects.toThrow();
    const [o] = await listOpportunities(db, { includeDemo: true, status: "EXPIRED", limit: 1 });
    const ex = await db.tradeExecution.create({
      data: { userId: user.id, opportunityId: o!.id, mode: "MANUAL", fundingMode: "USER" },
    });
    await expect(
      db.profitRecord.create({
        data: {
          executionId: ex.id,
          resultKind: "SIMULATED",
          amountIn: toDbAmount(1n),
          amountOut: toDbAmount(1n),
          gasCostNative: toDbAmount(0n),
          netProfit: toDbAmount(0n),
          priceSource: "test",
        },
      }),
    ).rejects.toThrow(/profit_records_realized_only/);
  });
  it("indexes pools idempotently, creates unknown tokens, lists only validated ones, stores snapshots", async () => {
    await syncRegistry(db, [eth()]);
    const STRANGE = "0x1111111111111111111111111111111111111111";
    const pools = [
      {
        dexKey: "uniswap-v2",
        address: "0xB4e16d0168e52d35CaCD2c6185b44281Ec28C9Dc",
        token0: { address: USDC, decimals: 6 },
        token1: { address: WETH, decimals: 18 },
        feeBps: 30,
        poolType: "CONSTANT_PRODUCT" as const,
        isValidated: true,
      },
      {
        dexKey: "sushiswap-v2",
        address: "0x2222222222222222222222222222222222222222",
        token0: { address: STRANGE, decimals: 9, symbol: "ODD" },
        token1: { address: WETH, decimals: 18 },
        feeBps: 30,
        poolType: "CONSTANT_PRODUCT" as const,
        isValidated: false,
      },
    ];
    expect(await upsertPools(db, 1, pools)).toEqual({ upserted: 2, validated: 1, newTokens: 1 });
    expect(await upsertPools(db, 1, pools)).toEqual({ upserted: 2, validated: 1, newTokens: 0 });
    await expect(upsertPools(db, 1, [{ ...pools[0]!, dexKey: "nope" }])).rejects.toThrow(/not in the registry/);

    const active = await listActivePools(db, 1);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ address: pools[0]!.address.toLowerCase(), dex: { key: "uniswap-v2" } });
    expect(active[0]!.token1).toMatchObject({ address: WETH.toLowerCase(), decimals: 18, symbol: "WETH" });

    const n = await insertPoolSnapshots(db, [
      {
        poolId: active[0]!.id,
        blockNumber: 100n,
        reserve0: 2n ** 112n - 1n,
        reserve1: 5n,
        liquidityUsd: 123_456_789n * 10n ** 16n,
      },
    ]);
    expect(n).toBe(1);
    const snap = await db.poolSnapshot.findFirstOrThrow({ where: { poolId: active[0]!.id } });
    expect(snap.reserve0?.toFixed()).toBe((2n ** 112n - 1n).toString()); // float-ok: exact decimal string
    expect(snap.liquidityUsd?.toFixed()).toBe("1234567.89"); // float-ok: exact decimal string

    await updateTokenRiskFlags(db, 1, STRANGE, { safe: false, reasons: ["FEE_ON_TRANSFER"] });
    const idx = await tokenSafetyIndex(db, 1);
    expect(idx.get(STRANGE)).toMatchObject({ isAllowlisted: false, riskFlags: { safe: false } });
  });
  it("refreshes an engine opportunity in place per route, then expires it by block", async () => {
    const [pool] = await listActivePools(db, 1);
    const hop = {
      poolId: pool!.id,
      dexId: pool!.dex.id,
      tokenInId: pool!.token0.id,
      tokenOutId: pool!.token1.id,
      amountIn: 10n,
      expectedOut: 11n,
      minOut: 10n,
      feeBps: 30,
    };
    const opp = (blockNumber: bigint, netProfit: bigint) => ({
      networkId: 1,
      routeKey: "route-a",
      type: "SIMPLE" as const,
      startTokenId: pool!.token0.id,
      amountIn: 10n,
      expectedOut: 12n,
      grossProfit: 2n,
      gasCostNative: 1n,
      netProfit,
      netProfitUsd: "0.5",
      profitBps: 10,
      slippageBps: 50,
      priceImpactBps: 3,
      riskScore: 20,
      breakdown: { netProfit: netProfit.toString(), dexFees: ["1", "2"] },
      blockNumber,
      resultKind: "ESTIMATED" as const,
      isDemo: false,
      expiresAt: new Date(Date.now() + 60_000),
      routes: [hop, { ...hop, tokenInId: hop.tokenOutId, tokenOutId: hop.tokenInId }],
    });
    const a = await upsertActiveOpportunity(db, opp(200n, 1n));
    const b = await upsertActiveOpportunity(db, opp(201n, 2n));
    expect(a.created).toBe(true);
    expect(b).toEqual({ id: a.id, created: false });
    const row = await db.arbitrageOpportunity.findUniqueOrThrow({ where: { id: a.id }, include: { routes: true } });
    expect(row.blockNumber).toBe(201n);
    expect(row.netProfit.toFixed()).toBe("2"); // float-ok: exact decimal string
    expect(row.routes).toHaveLength(2);

    expect(await expireStaleOpportunities(db, 1, 201n)).toEqual([]);
    expect(await expireStaleOpportunities(db, 1, 202n)).toEqual([a.id]);
    const c = await upsertActiveOpportunity(db, opp(300n, 3n));
    expect(c.created).toBe(true); // a new ACTIVE row once the old one expired
  });
});
