// Statements inside an interactive transaction share one connection, so they must run in sequence.
/* oxlint-disable no-await-in-loop */
import type { Db } from "../client";
import type { DexType, Prisma } from "../generated/prisma/client";
import { dbAddress } from "../money";

/**
 * Structural input for the registry sync, so @arb/db stays independent of @arb/config (D3 layers):
 * tools/src/seed.ts maps the validated network JSON onto these shapes.
 */
export interface RegistryNetworkInput {
  chainId: number;
  key: string;
  name: string;
  nativeSymbol: string;
  /** false for networks whose addresses aren't verified yet: nothing may trade there. */
  isActive: boolean;
  /** Full registry JSON snapshot. */
  config: Prisma.InputJsonValue;
  dexes: Array<{ key: string; type: DexType; factory: string; router?: string; quoter?: string }>;
  tokens: Array<{ symbol: string; address: string; decimals: number; allowlisted: boolean }>;
}

export interface RegistrySyncResult {
  networks: number;
  dexes: number;
  tokens: number;
}

/**
 * Idempotent upsert of networks, DEXes and tokens. Rows that disappeared from the registry are
 * deactivated / de-allowlisted, never deleted (history keeps its foreign keys).
 */
export async function syncRegistry(db: Db, networks: RegistryNetworkInput[]): Promise<RegistrySyncResult> {
  const result: RegistrySyncResult = { networks: 0, dexes: 0, tokens: 0 };
  for (const n of networks) {
    // one transaction per network keeps each atomic and small
    await db.$transaction(async (tx) => {
      await tx.network.upsert({
        where: { id: n.chainId },
        create: {
          id: n.chainId,
          key: n.key,
          name: n.name,
          nativeSymbol: n.nativeSymbol,
          isActive: n.isActive,
          config: n.config,
        },
        update: { key: n.key, name: n.name, nativeSymbol: n.nativeSymbol, isActive: n.isActive, config: n.config },
      });
      for (const d of n.dexes) {
        const data = {
          type: d.type,
          factory: dbAddress(d.factory),
          router: d.router ? dbAddress(d.router) : null,
          quoter: d.quoter ? dbAddress(d.quoter) : null,
          isActive: true,
        };
        await tx.dex.upsert({
          where: { networkId_key: { networkId: n.chainId, key: d.key } },
          create: { networkId: n.chainId, key: d.key, ...data },
          update: data,
        });
      }
      await tx.dex.updateMany({
        where: { networkId: n.chainId, key: { notIn: n.dexes.map((d) => d.key) } },
        data: { isActive: false },
      });
      for (const t of n.tokens) {
        const address = dbAddress(t.address);
        const data = { symbol: t.symbol, decimals: t.decimals, isAllowlisted: t.allowlisted };
        await tx.token.upsert({
          where: { networkId_address: { networkId: n.chainId, address } },
          create: { networkId: n.chainId, address, ...data },
          update: data,
        });
      }
      await tx.token.updateMany({
        where: { networkId: n.chainId, address: { notIn: n.tokens.map((t) => dbAddress(t.address)) } },
        data: { isAllowlisted: false },
      });
    });
    result.networks++;
    result.dexes += n.dexes.length;
    result.tokens += n.tokens.length;
  }
  return result;
}

export function listNetworks(db: Db) {
  return db.network.findMany({
    orderBy: { id: "asc" },
    include: { _count: { select: { dexes: true, tokens: true } } },
  });
}

export function findToken(db: Db, networkId: number, address: string) {
  return db.token.findUnique({ where: { networkId_address: { networkId, address: dbAddress(address) } } });
}
