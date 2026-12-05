import { AdapterError, type IDexAdapter, type PoolMeta } from "./types";

/**
 * AdapterRegistry (P2.6): adapters keyed by (chainId, dexKey). The engine resolves adapters here
 * and never imports a concrete DEX. Registering the same key twice is an error, not an override.
 */
export class AdapterRegistry {
  private readonly byKey = new Map<string, IDexAdapter>();

  private static key(chainId: number, dexKey: string): string {
    return `${chainId}:${dexKey}`;
  }

  register(adapter: IDexAdapter): this {
    const k = AdapterRegistry.key(adapter.chainId, adapter.key);
    if (this.byKey.has(k)) throw new AdapterError(`adapter ${k} is already registered`);
    this.byKey.set(k, adapter);
    return this;
  }

  get(chainId: number, dexKey: string): IDexAdapter {
    const a = this.byKey.get(AdapterRegistry.key(chainId, dexKey));
    if (!a) throw new AdapterError(`no adapter for ${dexKey} on chain ${chainId}`);
    return a;
  }

  has(chainId: number, dexKey: string): boolean {
    return this.byKey.has(AdapterRegistry.key(chainId, dexKey));
  }

  /** The adapter that owns a pool. */
  forPool(pool: PoolMeta): IDexAdapter {
    return this.get(pool.chainId, pool.dexKey);
  }

  /** All adapters on a chain, sorted by key (deterministic iteration). */
  list(chainId: number): IDexAdapter[] {
    return [...this.byKey.values()].filter((a) => a.chainId === chainId).toSorted((a, b) => a.key.localeCompare(b.key));
  }
}
