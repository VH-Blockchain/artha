// Statements inside an interactive transaction share one connection, so they must run in sequence.
/* oxlint-disable no-await-in-loop */
import { fromUnits } from "@arb/shared";
import type { Db } from "../client";
import type { PoolType, Prisma } from "../generated/prisma/client";
import { dbAddress, toDbAmount, toDbUsd } from "../money";

/**
 * Pool index (P2.13) and snapshots (P2.14). Inputs are structural (no @arb/dex-adapters import:
 * D3 layers); the worker maps adapter PoolMeta onto them.
 */
export interface PoolTokenInput {
  address: string;
  decimals: number;
  /** Used only when the token row does not exist yet (tokens from PairCreated logs). */
  symbol?: string;
}

export interface PoolUpsertInput {
  dexKey: string;
  address: string;
  token0: PoolTokenInput;
  token1: PoolTokenInput;
  feeBps: number;
  feePips?: number | null;
  tickSpacing?: number | null;
  poolType: PoolType;
  /** Passed P2.11 validation at the indexer's block. Invalid pools stay indexed but unused. */
  isValidated: boolean;
  createdBlock?: bigint | null;
}

export interface PoolUpsertResult {
  upserted: number;
  validated: number;
  newTokens: number;
}

/**
 * Idempotent upsert of pools (and unknown tokens, created non-allowlisted). Demo pools are never
 * touched: an address collision with a demo row is skipped.
 */
export async function upsertPools(db: Db, networkId: number, pools: PoolUpsertInput[]): Promise<PoolUpsertResult> {
  const result: PoolUpsertResult = { upserted: 0, validated: 0, newTokens: 0 };
  if (!pools.length) return result;
  const dexes = await db.dex.findMany({ where: { networkId }, select: { id: true, key: true } });
  const dexId = new Map(dexes.map((d) => [d.key, d.id]));

  await db.$transaction(async (tx) => {
    const tokenIds = new Map<string, string>();
    const tokenId = async (t: PoolTokenInput): Promise<string> => {
      const address = dbAddress(t.address);
      const cached = tokenIds.get(address);
      if (cached) return cached;
      const existing = await tx.token.findUnique({
        where: { networkId_address: { networkId, address } },
        select: { id: true },
      });
      const id =
        existing?.id ??
        (
          await tx.token.create({
            data: { networkId, address, symbol: t.symbol ?? "UNKNOWN", decimals: t.decimals, isAllowlisted: false },
            select: { id: true },
          })
        ).id;
      if (!existing) result.newTokens++;
      tokenIds.set(address, id);
      return id;
    };

    for (const p of pools) {
      const dex = dexId.get(p.dexKey);
      if (!dex) throw new Error(`dex ${p.dexKey} is not in the registry for network ${networkId}`);
      const address = dbAddress(p.address);
      const demo = await tx.pool.findFirst({ where: { networkId, address, isDemo: true }, select: { id: true } });
      if (demo) continue;
      const data = {
        dexId: dex,
        token0Id: await tokenId(p.token0),
        token1Id: await tokenId(p.token1),
        feeBps: p.feeBps,
        feePips: p.feePips ?? null,
        tickSpacing: p.tickSpacing ?? null,
        poolType: p.poolType,
        isValidated: p.isValidated,
      };
      await tx.pool.upsert({
        where: { networkId_address: { networkId, address } },
        create: { networkId, address, createdBlock: p.createdBlock ?? null, ...data },
        update: data,
      });
      result.upserted++;
      if (p.isValidated) result.validated++;
    }
  });
  return result;
}

/** Validated, non-demo pools on active DEXes: what price-monitor watches and the engine trades. */
export async function listActivePools(db: Db, networkId: number) {
  const rows = await db.pool.findMany({
    where: { networkId, isValidated: true, isDemo: false, dex: { isActive: true } },
    orderBy: { address: "asc" },
    select: {
      id: true,
      address: true,
      feeBps: true,
      feePips: true,
      tickSpacing: true,
      poolType: true,
      dex: { select: { id: true, key: true, type: true } },
      token0: { select: { id: true, address: true, decimals: true, symbol: true } },
      token1: { select: { id: true, address: true, decimals: true, symbol: true } },
    },
  });
  return rows;
}

export type ActivePool = Awaited<ReturnType<typeof listActivePools>>[number];

export interface PoolSnapshotInput {
  poolId: string;
  blockNumber: bigint;
  reserve0?: bigint;
  reserve1?: bigint;
  sqrtPriceX96?: bigint;
  liquidity?: bigint;
  tick?: number;
  /** 1e18 fixed point. */
  liquidityUsd?: bigint;
}

/** Bulk insert (P2.14 samples every N blocks). Returns rows written. */
export async function insertPoolSnapshots(db: Db, rows: PoolSnapshotInput[]): Promise<number> {
  if (!rows.length) return 0;
  const data: Prisma.PoolSnapshotCreateManyInput[] = rows.map((r) => ({
    poolId: r.poolId,
    blockNumber: r.blockNumber,
    reserve0: r.reserve0 === undefined ? null : toDbAmount(r.reserve0),
    reserve1: r.reserve1 === undefined ? null : toDbAmount(r.reserve1),
    sqrtPriceX96: r.sqrtPriceX96 === undefined ? null : toDbAmount(r.sqrtPriceX96),
    liquidity: r.liquidity === undefined ? null : toDbAmount(r.liquidity),
    tick: r.tick ?? null,
    liquidityUsd: r.liquidityUsd === undefined ? null : toDbUsd(fromUnits(r.liquidityUsd, 18)),
  }));
  const res = await db.poolSnapshot.createMany({ data });
  return res.count;
}

/** P2.12 result storage. */
export async function updateTokenRiskFlags(
  db: Db,
  networkId: number,
  address: string,
  flags: Prisma.InputJsonValue,
): Promise<void> {
  await db.token.update({
    where: { networkId_address: { networkId, address: dbAddress(address) } },
    data: { riskFlags: flags },
  });
}

/** Tokens on a network with their allowlist state and stored risk flags, keyed by lowercase address. */
export async function tokenSafetyIndex(db: Db, networkId: number) {
  const rows = await db.token.findMany({
    where: { networkId },
    select: { id: true, address: true, symbol: true, decimals: true, isAllowlisted: true, riskFlags: true },
  });
  return new Map(rows.map((r) => [r.address, r]));
}
