/**
 * pnpm db:seed           networks, DEXes and allowlisted tokens from packages/config/networks (P1.7)
 * pnpm db:seed:demo      + 🧪 demo opportunities on Ethereum (isDemo, resultKind DEMO; ADR-015)
 *
 * Lives in tools because it joins two same-layer packages (@arb/config → @arb/db, D3).
 * Idempotent: safe to re-run after editing the registry.
 */
import { pathToFileURL } from "node:url";
import { loadEnv, networks, type NetworkConfig } from "@arb/config";
import { createDb, type RegistryNetworkInput, seedDemoOpportunities, syncRegistry } from "@arb/db";

export function toRegistryInput(n: NetworkConfig): RegistryNetworkInput {
  return {
    chainId: n.chainId,
    key: n.key,
    name: n.name,
    nativeSymbol: n.nativeToken.symbol,
    isActive: n.verified || n.isLocal,
    config: n,
    dexes: n.dexes.map((d) => ({
      key: d.key,
      type: d.type,
      factory: d.factory,
      ...(d.router ? { router: d.router } : {}),
      ...(d.quoter ? { quoter: d.quoter } : {}),
    })),
    tokens: n.tokens.map((t) => ({
      symbol: t.symbol,
      address: t.address,
      decimals: t.decimals,
      allowlisted: t.allowlisted,
    })),
  };
}

export function demoSeedRefusal(env: { APP_ENV: string; DEMO_MODE: boolean }): string | null {
  if (env.APP_ENV === "production") return "refusing to seed demo data when APP_ENV=production (ADR-015)";
  if (!env.DEMO_MODE) return "DEMO_MODE is false: set DEMO_MODE=true in .env to seed demo opportunities";
  return null;
}

async function main(): Promise<number> {
  const env = loadEnv();
  const demo = process.argv.includes("--demo");
  if (!env.DATABASE_URL) {
    console.error("DATABASE_URL is not set (see .env.example)");
    return 1;
  }
  const refusal = demo ? demoSeedRefusal(env) : null;
  if (refusal) {
    console.error(`✗ ${refusal}`);
    return 1;
  }
  const db = createDb(env.DATABASE_URL);
  try {
    const r = await syncRegistry(db, [...networks.values()].map(toRegistryInput));
    console.log(`✓ registry: ${r.networks} networks, ${r.dexes} DEXes, ${r.tokens} tokens`);
    if (demo) {
      const d = await seedDemoOpportunities(db, 1);
      console.log(`✓ demo: ${d.opportunities} 🧪 DEMO opportunities on Ethereum (replaced ${d.removed})`);
    }
    return 0;
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(1);
    },
  );
}
