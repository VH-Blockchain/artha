import type { Db } from "./client";
import { createOpportunity, deleteDemoOpportunities } from "./repositories/opportunities";

/**
 * 🧪 Demo data (ADR-015): clearly fake opportunities so the UI has something to show before the
 * engine runs (Phase 3). Every row is isDemo = true and resultKind = DEMO, the API labels them,
 * and the CLI refuses to run when APP_ENV=production. Pools are placeholders (isDemo, never
 * validated) with recognisable addresses 0x00…de0001, 0x00…de0002, …
 */
const DEMO_POOL_PREFIX = "0x0000000000000000000000000000000000de";

function demoPoolAddress(n: number): string {
  return `${DEMO_POOL_PREFIX}${n.toString(16).padStart(4, "0")}`;
}

export interface DemoSeedResult {
  opportunities: number;
  removed: number;
}

/** Replaces previous demo rows on `networkId`. Needs the registry seeded (WETH, USDC, WBTC + two V2 DEXes). */
export async function seedDemoOpportunities(db: Db, networkId: number, now = new Date()): Promise<DemoSeedResult> {
  const tokens = await db.token.findMany({ where: { networkId, symbol: { in: ["WETH", "USDC", "WBTC"] } } });
  const dexes = await db.dex.findMany({
    where: { networkId, type: "UNISWAP_V2", isActive: true },
    orderBy: { key: "asc" },
  });
  const tok = (s: string) => {
    const t = tokens.find((x) => x.symbol === s);
    if (!t) throw new Error(`demo seed: token ${s} not in registry for chain ${networkId}; run pnpm db:seed first`);
    return t;
  };
  const [dexA, dexB] = dexes;
  if (!dexA || !dexB) throw new Error(`demo seed: needs two UNISWAP_V2 DEXes on chain ${networkId}`);
  const weth = tok("WETH");
  const usdc = tok("USDC");
  const wbtc = tok("WBTC");

  const removed = await deleteDemoOpportunities(db);
  await db.pool.deleteMany({ where: { networkId, isDemo: true } });

  const pool = async (n: number, dexId: string, t0: string, t1: string) =>
    (
      await db.pool.create({
        data: {
          networkId,
          dexId,
          address: demoPoolAddress(n),
          token0Id: t0,
          token1Id: t1,
          feeBps: 30,
          poolType: "CONSTANT_PRODUCT",
          isDemo: true,
          isValidated: false,
        },
      })
    ).id;
  const pA = await pool(1, dexA.id, weth.id, usdc.id);
  const pB = await pool(2, dexB.id, weth.id, usdc.id);
  const pC = await pool(3, dexA.id, usdc.id, wbtc.id);
  const pD = await pool(4, dexB.id, wbtc.id, weth.id);

  const E18 = 10n ** 18n;
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
  const common = {
    networkId,
    startTokenId: weth.id,
    blockNumber: 0n,
    resultKind: "DEMO" as const,
    isDemo: true,
    expiresAt,
    slippageBps: 50,
  };

  // 1) SIMPLE: buy USDC on A, sell on B. 2 WETH in.
  await createOpportunity(db, {
    ...common,
    type: "SIMPLE",
    amountIn: 2n * E18,
    expectedOut: 2_012_000_000_000_000_000n,
    grossProfit: 12_000_000_000_000_000n,
    gasCostNative: 2_100_000_000_000_000n,
    gasCostUsd: "6.30",
    netProfit: 9_900_000_000_000_000n,
    netProfitUsd: "29.70",
    profitBps: 49,
    priceImpactBps: 12,
    riskScore: 20,
    breakdown: { note: "DEMO data: not a real opportunity", gasUnits: "210000" },
    routes: [
      {
        poolId: pA,
        dexId: dexA.id,
        tokenInId: weth.id,
        tokenOutId: usdc.id,
        amountIn: 2n * E18,
        expectedOut: 6_030_000_000n,
        minOut: 6_000_000_000n,
        feeBps: 30,
      },
      {
        poolId: pB,
        dexId: dexB.id,
        tokenInId: usdc.id,
        tokenOutId: weth.id,
        amountIn: 6_030_000_000n,
        expectedOut: 2_012_000_000_000_000_000n,
        minOut: 2_002_000_000_000_000_000n,
        feeBps: 30,
      },
    ],
  });

  // 2) TRIANGULAR: WETH → USDC → WBTC → WETH. 1 WETH in.
  await createOpportunity(db, {
    ...common,
    type: "TRIANGULAR",
    amountIn: E18,
    expectedOut: 1_006_500_000_000_000_000n,
    grossProfit: 6_500_000_000_000_000n,
    gasCostNative: 3_000_000_000_000_000n,
    gasCostUsd: "9.00",
    netProfit: 3_500_000_000_000_000n,
    netProfitUsd: "10.50",
    profitBps: 35,
    priceImpactBps: 18,
    riskScore: 45,
    breakdown: { note: "DEMO data: not a real opportunity", gasUnits: "300000" },
    routes: [
      {
        poolId: pA,
        dexId: dexA.id,
        tokenInId: weth.id,
        tokenOutId: usdc.id,
        amountIn: E18,
        expectedOut: 3_015_000_000n,
        minOut: 3_000_000_000n,
        feeBps: 30,
      },
      {
        poolId: pC,
        dexId: dexA.id,
        tokenInId: usdc.id,
        tokenOutId: wbtc.id,
        amountIn: 3_015_000_000n,
        expectedOut: 3_300_000n,
        minOut: 3_283_000n,
        feeBps: 30,
      },
      {
        poolId: pD,
        dexId: dexB.id,
        tokenInId: wbtc.id,
        tokenOutId: weth.id,
        amountIn: 3_300_000n,
        expectedOut: 1_006_500_000_000_000_000n,
        minOut: 1_001_400_000_000_000_000n,
        feeBps: 30,
      },
    ],
  });

  // 3) Unprofitable after gas: shows that gross > 0 is not enough (golden rule 2).
  await createOpportunity(db, {
    ...common,
    type: "SIMPLE",
    amountIn: E18 / 2n,
    expectedOut: 501_000_000_000_000_000n,
    grossProfit: 1_000_000_000_000_000n,
    gasCostNative: 2_100_000_000_000_000n,
    gasCostUsd: "6.30",
    netProfit: -1_100_000_000_000_000n,
    netProfitUsd: "-3.30",
    profitBps: -22,
    priceImpactBps: 4,
    riskScore: 10,
    breakdown: { note: "DEMO data: gross profit eaten by gas", gasUnits: "210000" },
    routes: [
      {
        poolId: pB,
        dexId: dexB.id,
        tokenInId: weth.id,
        tokenOutId: usdc.id,
        amountIn: E18 / 2n,
        expectedOut: 1_506_000_000n,
        minOut: 1_498_000_000n,
        feeBps: 30,
      },
      {
        poolId: pA,
        dexId: dexA.id,
        tokenInId: usdc.id,
        tokenOutId: weth.id,
        amountIn: 1_506_000_000n,
        expectedOut: 501_000_000_000_000_000n,
        minOut: 498_500_000_000_000_000n,
        feeBps: 30,
      },
    ],
  });

  return { opportunities: 3, removed };
}
