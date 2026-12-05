// Sequential on purpose: whale/front-runner transactions must land in order.
/* oxlint-disable no-await-in-loop */
import {
  type Address,
  BaseError,
  createTestClient,
  decodeErrorResult,
  type Hex,
  http,
  isHex,
  maxUint256,
  parseUnits,
} from "viem";
import { arbExecutorAbi, executorFactoryAbi } from "@arb/contracts-sdk";
import { artifact, clients, PLAN, USER, WHALE } from "../src/fixture.ts";
import { URLS } from "../src/stack.ts";

/** Test-side chain actions: the whale, the front-runner and on-chain assertions (viem against anvil). */
export const { publicClient, wallet, chain } = clients(URLS.rpc);
const testClient = createTestClient({ mode: "anvil", transport: http(URLS.rpc) });
const ERC20 = artifact("MockERC20").abi;
const ROUTER = artifact("MockV2Router").abi;

async function send(
  from: Address,
  address: Address,
  abi: typeof ERC20,
  functionName: string,
  args: readonly unknown[],
) {
  const hash = await wallet.writeContract({ abi, address, functionName, args, account: from, chain });
  const r = await publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
  return r;
}

export async function whaleApprovals(): Promise<void> {
  for (const router of [PLAN.uniRouter, PLAN.sushiRouter]) {
    await send(WHALE, PLAN.weth, ERC20, "approve", [router, maxUint256]);
    await send(WHALE, PLAN.usdc, ERC20, "approve", [router, maxUint256]);
  }
}

/** Step 2: the whale dumps WETH on SushiSwap, so WETH is cheaper there than on Uniswap. */
export const whaleDumpOnSushi = (weth: string) =>
  send(WHALE, PLAN.sushiRouter, ROUTER, "swapExactTokensForTokens", [
    parseUnits(weth, 18),
    0n,
    [PLAN.weth, PLAN.usdc],
    WHALE,
    maxUint256,
  ]);

export async function userExecutor(): Promise<Address | undefined> {
  const list = await publicClient.readContract({
    address: PLAN.executorFactory,
    abi: executorFactoryAbi,
    functionName: "executorsOf",
    args: [USER],
  });
  return list[0];
}

const dataOf = (x: unknown): Hex | null =>
  typeof x === "object" && x !== null && "data" in x && typeof x.data === "string" && isHex(x.data) ? x.data : null;

/** Why a call reverts with the executor's ABI ("ok" when it succeeds). */
export async function revertName(to: Address, data: Hex): Promise<string> {
  try {
    await publicClient.call({ account: USER, to, data });
    return "ok";
  } catch (e) {
    const errData = dataOf(e instanceof BaseError ? e.walk((x) => dataOf(x) !== null) : null);
    if (!errData) return "unknown";
    try {
      return decodeErrorResult({ abi: arbExecutorAbi, data: errData }).errorName;
    } catch {
      return `undecoded ${errData.slice(0, 10)}`;
    }
  }
}

/**
 * The front-runner: buys WETH on SushiSwap (the arbitrage's cheap leg) just before the user's transaction.
 * Picks the smallest buy that makes the user's exact transaction fail the contract's *minimum-profit* check
 * while every per-hop min-out still passes, found by trying sizes on anvil snapshots.
 */
export async function frontRunToMinProfit(tx: { to: Address; data: Hex }): Promise<{ usdcIn: bigint; reason: string }> {
  for (let usdc = parseUnits("500", 6); usdc < parseUnits("3000000", 6); usdc = (usdc * 3n) / 2n) {
    const snap = await testClient.snapshot();
    await wallet.writeContract({
      abi: ROUTER,
      address: PLAN.sushiRouter,
      functionName: "swapExactTokensForTokens",
      args: [usdc, 0n, [PLAN.usdc, PLAN.weth], WHALE, maxUint256],
      account: WHALE,
      chain,
    });
    await testClient.mine({ blocks: 1 });
    const reason = await revertName(tx.to, tx.data);
    await testClient.revert({ id: snap });
    if (reason === "InsufficientProfit") {
      await send(WHALE, PLAN.sushiRouter, ROUTER, "swapExactTokensForTokens", [
        usdc,
        0n,
        [PLAN.usdc, PLAN.weth],
        WHALE,
        maxUint256,
      ]);
      return { usdcIn: usdc, reason };
    }
    if (reason !== "ok") throw new Error(`front-run size ${usdc} skipped the min-profit band: ${reason}`);
  }
  throw new Error("no front-run size trips InsufficientProfit");
}
