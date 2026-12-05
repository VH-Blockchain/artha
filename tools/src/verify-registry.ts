/**
 * pnpm registry:verify [--chain <id>]... [--rpc <id>=<url>]...
 *
 * Proves every address in the network registry on-chain (P1.4, see registry-checks.ts).
 * RPC per chain: --rpc flag, else RPC_URLS_<id> from .env (first URL). Read-only calls only.
 * Exit code 1 if any check fails, so it can gate CI once RPC secrets exist there.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { config as loadDotenv } from "dotenv";
import { createPublicClient, http } from "viem";
import { findRepoRoot, networks, redactUrl, rpcUrlsFor } from "@arb/config";
import { verifyNetwork } from "./registry-checks";

export interface VerifyArgs {
  chains: number[];
  rpc: Map<number, string>;
}

export function parseVerifyArgs(argv: string[]): VerifyArgs {
  const chains: number[] = [];
  const rpc = new Map<number, string>();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--chain" && value) {
      chains.push(Number.parseInt(value, 10));
      i++;
    } else if (flag === "--rpc" && value) {
      const eq = value.indexOf("=");
      if (eq < 1) throw new Error(`--rpc expects <chainId>=<url>, got "${value}"`);
      rpc.set(Number.parseInt(value.slice(0, eq), 10), value.slice(eq + 1));
      i++;
    } else {
      throw new Error(`unknown argument "${flag}". Usage: registry:verify [--chain <id>]... [--rpc <id>=<url>]...`);
    }
  }
  for (const id of [...chains, ...rpc.keys()]) {
    if (!networks.has(id)) throw new Error(`chainId ${id} is not in packages/config/networks`);
  }
  return { chains, rpc };
}

async function main(): Promise<number> {
  loadDotenv({ path: join(findRepoRoot(), ".env"), quiet: true });
  const args = parseVerifyArgs(process.argv.slice(2));
  const targets = args.chains.length
    ? args.chains
    : [...networks.values()].filter((n) => n.verified && !n.isLocal).map((n) => n.chainId);

  let failed = 0;
  for (const id of targets) {
    const net = networks.get(id)!;
    const url = args.rpc.get(id) ?? rpcUrlsFor(id)[0];
    if (!url) {
      console.log(`\n${net.name} (${id}): SKIPPED, no RPC. Set RPC_URLS_${id} in .env or pass --rpc ${id}=<url>`);
      failed++;
      continue;
    }
    console.log(`\n${net.name} (${id}) via ${redactUrl(url)}${net.verified ? "" : "  [registry: unverified]"}`);
    // viem's transport retries transient errors; the reader never sends transactions.
    const client = createPublicClient({ transport: http(url, { retryCount: 3, retryDelay: 500 }) });
    // oxlint-disable-next-line no-await-in-loop -- one chain at a time keeps the report readable
    const results = await verifyNetwork(net, client);
    for (const r of results) console.log(`  ${r.ok ? "✓" : "✗"} ${r.label}${r.detail ? `: ${r.detail}` : ""}`);
    const bad = results.filter((r) => !r.ok).length;
    failed += bad;
    console.log(`  ${results.length - bad}/${results.length} checks passed`);
  }
  console.log(failed ? `\n✗ Registry verification FAILED (${failed} problem(s)).` : "\n✓ Registry verified on-chain.");
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : e);
      process.exit(2);
    },
  );
}
