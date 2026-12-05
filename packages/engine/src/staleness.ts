/**
 * Staleness guard (P3.12). An opportunity priced at block B is valid while current − B ≤ maxAgeBlocks.
 * After that it is EXPIRED (the worker updates the rows; the API never offers it for execution).
 */
export function isStale(blockNumber: bigint, currentBlock: bigint, maxAgeBlocks: bigint): boolean {
  return currentBlock - blockNumber > maxAgeBlocks;
}

/** Wall-clock expiry for the row, matching maxAgeBlocks on this chain (a backstop for the block check). */
export function expiresAt(now: Date, maxAgeBlocks: bigint, blockTimeMs: number): Date {
  return new Date(now.getTime() + (Number(maxAgeBlocks) + 1) * blockTimeMs); // float-ok: small block count → ms
}

/** Oldest block still valid at `currentBlock`: rows priced before it are expired. */
export function minValidBlock(currentBlock: bigint, maxAgeBlocks: bigint): bigint {
  return currentBlock - maxAgeBlocks;
}
