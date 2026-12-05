/* oxlint-disable no-console, no-await-in-loop -- demo CLI; trades are sequential */
import { formatUnits, maxUint256, parseAbi, parseUnits } from "viem";
import { artifact, clients, DEFAULT_PORT, PLAN, WHALE } from "./fixture.ts";

/**
 * `pnpm --filter @arb/e2e market`: live market activity on the local DEX fixture (`pnpm --filter @arb/e2e
 * chain`). Every few seconds the whale trades on SushiSwap in a random direction, pulled back toward Uniswap's
 * price, so gaps open and close and the dashboard shows opportunities appearing, updating and expiring.
 */
const rpc = `http://127.0.0.1:${process.env["E2E_ANVIL_PORT"] ?? DEFAULT_PORT}`;
const everyMs = Number(process.env["MARKET_EVERY_MS"] ?? 8_000);
const { publicClient, wallet, chain } = clients(rpc);
const ERC20 = artifact("MockERC20").abi;
const ROUTER = artifact("MockV2Router").abi;
const FACTORY_ABI = parseAbi(["function getPair(address, address) view returns (address)"]);
const PAIR_ABI = parseAbi([
  "function getReserves() view returns (uint112, uint112, uint32)",
  "function token0() view returns (address)",
]);

async function send(address: `0x${string}`, abi: typeof ERC20, functionName: string, args: readonly unknown[]) {
  const hash = await wallet.writeContract({ abi, address, functionName, args, account: WHALE, chain });
  return publicClient.waitForTransactionReceipt({ hash });
}

/** USDC per WETH (6 decimals) on a fixture DEX. */
async function price(factory: `0x${string}`): Promise<bigint> {
  const pair = await publicClient.readContract({
    address: factory,
    abi: FACTORY_ABI,
    functionName: "getPair",
    args: [PLAN.weth, PLAN.usdc],
  });
  const [[r0, r1], t0] = await Promise.all([
    publicClient.readContract({ address: pair, abi: PAIR_ABI, functionName: "getReserves" }),
    publicClient.readContract({ address: pair, abi: PAIR_ABI, functionName: "token0" }),
  ]);
  const [weth, usdc] = t0.toLowerCase() === PLAN.weth.toLowerCase() ? [r0, r1] : [r1, r0];
  return (usdc * 10n ** 18n) / weth;
}

for (const t of [PLAN.weth, PLAN.usdc]) await send(t, ERC20, "approve", [PLAN.sushiRouter, maxUint256]);
console.log(`market maker running on ${rpc}: one SushiSwap trade every ${everyMs} ms (Ctrl-C to stop)`);
for (;;) {
  const [uni, sushi] = await Promise.all([price(PLAN.uniFactory), price(PLAN.sushiFactory)]);
  const gapBps = ((sushi - uni) * 10_000n) / uni;
  // Random walk with mean reversion: beyond ±8% always trade back toward Uniswap.
  const sellWeth = gapBps > 800n ? true : gapBps < -800n ? false : Math.random() < 0.5; // float-ok: demo randomness
  const size = 10 + Math.floor(Math.random() * 30); // float-ok: 10..39 WETH equivalent
  const amount = sellWeth ? parseUnits(String(size), 18) : (parseUnits(String(size), 18) * sushi) / 10n ** 18n;
  await send(PLAN.sushiRouter, ROUTER, "swapExactTokensForTokens", [
    amount,
    0n,
    sellWeth ? [PLAN.weth, PLAN.usdc] : [PLAN.usdc, PLAN.weth],
    WHALE,
    maxUint256,
  ]);
  console.log(
    `${new Date().toLocaleTimeString()} ${sellWeth ? "sold" : "bought"} ${size} WETH on SushiSwap · Uni ${formatUnits(uni, 6)} · Sushi ${formatUnits(sushi, 6)} · gap ${Number(gapBps) / 100}%`,
  ); // float-ok: log
  await new Promise((r) => setTimeout(r, everyMs));
}
