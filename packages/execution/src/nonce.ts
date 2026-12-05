import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import type { Address } from "viem";

/**
 * Nonce manager per (chain, operator address) (P5.15). Several workers may submit for the same operator, so
 * nonce assignment is serialized with a Redis lock. The next nonce is max(pending count on-chain, the last
 * nonce we handed out + 1), so a tx still in the mempool isn't overwritten and a restart resyncs from chain.
 * The stored nonce only advances when the callback (sign + record + broadcast) succeeds.
 */
const RELEASE_LUA = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end`;

export interface NonceSource {
  getTransactionCount(args: { address: Address; blockTag: "pending" }): Promise<number>;
}

export class NonceLockTimeout extends Error {
  constructor(key: string) {
    super(`could not acquire nonce lock ${key}`);
    this.name = "NonceLockTimeout";
  }
}

export class NonceManager {
  constructor(
    private readonly redis: Redis,
    private readonly opts: { lockMs?: number; waitMs?: number } = {},
  ) {}

  async withNonce<T>(
    chainId: number,
    address: Address,
    chain: NonceSource,
    fn: (nonce: number) => Promise<T>,
  ): Promise<T> {
    const key = `nonce:${chainId}:${address.toLowerCase()}`;
    const lock = `${key}:lock`;
    const token = randomUUID();
    const deadline = Date.now() + (this.opts.waitMs ?? 15_000);
    // oxlint-disable-next-line no-await-in-loop -- polling a lock
    while ((await this.redis.set(lock, token, "PX", this.opts.lockMs ?? 30_000, "NX")) !== "OK") {
      if (Date.now() > deadline) throw new NonceLockTimeout(lock);
      // oxlint-disable-next-line no-await-in-loop -- polling a lock
      await new Promise((r) => setTimeout(r, 50));
    }
    try {
      const [onchain, stored] = await Promise.all([
        chain.getTransactionCount({ address, blockTag: "pending" }),
        this.redis.get(key),
      ]);
      const nonce = Math.max(onchain, stored === null ? 0 : Number(stored)); // float-ok: nonces are small integers
      const result = await fn(nonce);
      await this.redis.set(key, String(nonce + 1), "EX", 7 * 86_400);
      return result;
    } finally {
      await this.redis.eval(RELEASE_LUA, 1, lock, token);
    }
  }
}
