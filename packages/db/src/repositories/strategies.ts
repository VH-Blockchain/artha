// Statements inside an interactive transaction share one connection, so they must run in sequence.
/* oxlint-disable no-await-in-loop */
import type { Db } from "../client";
import type { ExecutionMode, StrategyStatus } from "../generated/prisma/client";
import { dbAddress, fromDbAmount, fromDbUsd, toDbAmount, toDbUsd } from "../money";

/** Strategies with versioned configurations (P5.9). Every change creates a new version; one is current. */
export interface StrategyConfigInput {
  minNetProfitUsd: string;
  maxTradeSize: bigint;
  maxGasPriceWei: bigint;
  maxGasSpendDaily: bigint;
  maxSlippageBps: number;
  dailySpendLimitUsd: string;
  allowedTokens: string[];
  allowedDexes: string[];
  allowedNetworks: number[];
  useFlashLoan: boolean;
}

function configData(c: StrategyConfigInput) {
  return {
    minNetProfitUsd: toDbUsd(c.minNetProfitUsd),
    maxTradeSize: toDbAmount(c.maxTradeSize),
    maxGasPriceWei: toDbAmount(c.maxGasPriceWei),
    maxGasSpendDaily: toDbAmount(c.maxGasSpendDaily),
    maxSlippageBps: c.maxSlippageBps,
    dailySpendLimitUsd: toDbUsd(c.dailySpendLimitUsd),
    allowedTokens: c.allowedTokens.map(dbAddress),
    allowedDexes: c.allowedDexes,
    allowedNetworks: c.allowedNetworks,
    useFlashLoan: c.useFlashLoan,
  };
}

const withCurrent = {
  configurations: { where: { isCurrent: true }, take: 1 },
} as const;

type Row = Awaited<ReturnType<typeof getStrategyRow>>;

async function getStrategyRow(db: Db, userId: string, id: string) {
  return db.tradingStrategy.findFirst({ where: { id, userId }, include: withCurrent });
}

export function toStrategyView(s: NonNullable<Row>) {
  const c = s.configurations[0];
  if (!c) throw new Error(`strategy ${s.id} has no current configuration`);
  return {
    id: s.id,
    name: s.name,
    mode: s.mode,
    status: s.status,
    executorAddress: s.executorAddress,
    version: c.version,
    config: {
      minNetProfitUsd: fromDbUsd(c.minNetProfitUsd) ?? "0",
      maxTradeSize: fromDbAmount(c.maxTradeSize),
      maxGasPriceWei: fromDbAmount(c.maxGasPriceWei),
      maxGasSpendDaily: fromDbAmount(c.maxGasSpendDaily),
      maxSlippageBps: c.maxSlippageBps,
      dailySpendLimitUsd: fromDbUsd(c.dailySpendLimitUsd) ?? "0",
      allowedTokens: c.allowedTokens,
      allowedDexes: c.allowedDexes,
      allowedNetworks: c.allowedNetworks,
      useFlashLoan: c.useFlashLoan,
    },
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}
export type StrategyView = ReturnType<typeof toStrategyView>;

export async function createStrategy(
  db: Db,
  s: {
    userId: string;
    name: string;
    mode: ExecutionMode;
    executorAddress?: string | undefined;
    config: StrategyConfigInput;
  },
): Promise<StrategyView> {
  const row = await db.tradingStrategy.create({
    data: {
      userId: s.userId,
      name: s.name,
      mode: s.mode,
      executorAddress: s.executorAddress ? dbAddress(s.executorAddress) : null,
      configurations: { create: { version: 1, isCurrent: true, ...configData(s.config) } },
    },
    include: withCurrent,
  });
  return toStrategyView(row);
}

export async function listStrategies(db: Db, userId: string): Promise<StrategyView[]> {
  const rows = await db.tradingStrategy.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    include: withCurrent,
  });
  return rows.map(toStrategyView);
}

export async function getStrategy(db: Db, userId: string, id: string): Promise<StrategyView | null> {
  const row = await getStrategyRow(db, userId, id);
  return row ? toStrategyView(row) : null;
}

/** Name/executor in place; a config change creates version n+1 and makes it current (atomically). */
export async function updateStrategy(
  db: Db,
  userId: string,
  id: string,
  u: {
    name?: string | undefined;
    executorAddress?: string | null | undefined;
    config?: StrategyConfigInput | undefined;
  },
): Promise<StrategyView | null> {
  return db.$transaction(async (tx) => {
    const cur = await tx.tradingStrategy.findFirst({ where: { id, userId }, include: withCurrent });
    if (!cur) return null;
    await tx.tradingStrategy.update({
      where: { id },
      data: {
        ...(u.name === undefined ? {} : { name: u.name }),
        ...(u.executorAddress === undefined
          ? {}
          : { executorAddress: u.executorAddress === null ? null : dbAddress(u.executorAddress) }),
      },
    });
    if (u.config) {
      const version = (cur.configurations[0]?.version ?? 0) + 1;
      await tx.strategyConfiguration.updateMany({
        where: { strategyId: id, isCurrent: true },
        data: { isCurrent: false },
      });
      await tx.strategyConfiguration.create({
        data: { strategyId: id, version, isCurrent: true, ...configData(u.config) },
      });
    }
    const row = await tx.tradingStrategy.findFirstOrThrow({ where: { id }, include: withCurrent });
    return toStrategyView(row);
  });
}

export async function setStrategyStatus(db: Db, userId: string, id: string, status: StrategyStatus) {
  const r = await db.tradingStrategy.updateMany({ where: { id, userId }, data: { status } });
  return r.count === 1;
}

/** D11 level 2 (user kill switch): stop every active strategy of the user. Returns the ids stopped. */
export async function stopAllStrategies(db: Db, userId: string): Promise<string[]> {
  const active = await db.tradingStrategy.findMany({ where: { userId, status: "ACTIVE" }, select: { id: true } });
  if (active.length)
    await db.tradingStrategy.updateMany({ where: { userId, status: "ACTIVE" }, data: { status: "STOPPED" } });
  return active.map((a) => a.id);
}
