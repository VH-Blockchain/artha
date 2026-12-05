/**
 * Regenerates packages/amm-math/test/fixtures/v2-router-vectors.json by asking the DEPLOYED
 * UniswapV2Router02 (Ethereum) for getAmountOut / getAmountIn, which are pure functions of their
 * arguments. The committed file lets amm-math tests compare against real bytecode offline.
 *
 *   pnpm --filter @arb/tools gen:v2-vectors [--rpc https://…]   (default: RPC_URLS_1 from .env)
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { config as loadDotenv } from "dotenv";
import { createPublicClient, http, parseAbi } from "viem";
import { findRepoRoot, getNetwork, rpcUrlsFor } from "@arb/config";

const ABI = parseAbi([
  "function getAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) pure returns (uint256)",
  "function getAmountIn(uint256 amountOut, uint256 reserveIn, uint256 reserveOut) pure returns (uint256)",
]);

/** Deterministic xorshift so the vector set is reproducible. */
function* randomBigints(seed: bigint): Generator<bigint, never> {
  let x = seed;
  for (;;) {
    x ^= (x << 13n) & ((1n << 64n) - 1n);
    x ^= x >> 7n;
    x ^= (x << 17n) & ((1n << 64n) - 1n);
    yield x;
  }
}

async function main() {
  const root = findRepoRoot();
  loadDotenv({ path: join(root, ".env"), quiet: true });
  const i = process.argv.indexOf("--rpc");
  const rpc = i > 0 ? process.argv[i + 1] : rpcUrlsFor(1)[0];
  if (!rpc) throw new Error("no RPC: set RPC_URLS_1 or pass --rpc <url>");
  const router = getNetwork(1).dexes.find((d) => d.key === "uniswap-v2")!.router!;
  const client = createPublicClient({ transport: http(rpc, { retryCount: 3 }) });

  const UINT112 = (1n << 112n) - 1n;
  const rnd = randomBigints(0x9e3779b97f4a7c15n);
  const pick = (bits: number) => ((rnd.next().value * rnd.next().value) % (1n << BigInt(bits))) + 1n;
  const cases: Array<[bigint, bigint, bigint]> = [
    [1n, 1n, 1n],
    [1n, 10n ** 18n, 10n ** 18n],
    [10n ** 18n, 10n ** 18n, 10n ** 18n],
    [UINT112, UINT112, UINT112],
    [1n, UINT112, UINT112],
    [10n ** 6n, 5n * 10n ** 12n, 2n * 10n ** 21n], // ~ USDC/WETH shape
    [997n, 1000n, 1000n],
  ];
  for (let k = 0; k < 53; k++) cases.push([pick(96), pick(112), pick(112)]);

  const vectors = [];
  for (const [amount, rIn, rOut] of cases) {
    // oxlint-disable-next-line no-await-in-loop -- sequential: public RPCs rate-limit bursts
    const out = await client.readContract({
      address: router,
      abi: ABI,
      functionName: "getAmountOut",
      args: [amount, rIn, rOut],
    });
    let amountIn: string | null = null;
    if (amount < rOut) {
      // oxlint-disable-next-line no-await-in-loop -- as above
      const r = await client.readContract({
        address: router,
        abi: ABI,
        functionName: "getAmountIn",
        args: [amount, rIn, rOut],
      });
      amountIn = r.toString();
    }
    vectors.push({
      amount: amount.toString(),
      reserveIn: rIn.toString(),
      reserveOut: rOut.toString(),
      amountOut: out.toString(),
      amountIn,
    });
  }
  const block = await client.getBlockNumber();
  const file = join(root, "packages/amm-math/test/fixtures/v2-router-vectors.json");
  writeFileSync(
    file,
    `${JSON.stringify({ source: `UniswapV2Router02 ${router} on Ethereum (chainId 1), eth_call at block ${block}`, fee: "0.3% (997/1000)", vectors }, null, 2)}\n`,
  );
  console.log(`wrote ${vectors.length} vectors to ${file}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
