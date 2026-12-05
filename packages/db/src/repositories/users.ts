import type { Db } from "../client";
import { dbAddress } from "../money";

/** SIWE login (P5.1): one user per wallet address; first login creates both. */
export async function findOrCreateUserByWallet(db: Db, address: string) {
  const addr = dbAddress(address);
  return db.$transaction(async (tx) => {
    const wallet = await tx.wallet.findUnique({ where: { address: addr }, include: { user: true } });
    if (wallet) {
      await tx.wallet.update({ where: { id: wallet.id }, data: { lastLoginAt: new Date() } });
      return wallet.user;
    }
    return tx.user.create({
      data: { wallets: { create: { address: addr, isPrimary: true, lastLoginAt: new Date() } } },
    });
  });
}
