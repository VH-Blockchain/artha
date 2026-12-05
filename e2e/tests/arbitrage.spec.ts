import { createWriteStream, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { decodeEventLog, decodeFunctionData, type Hex, isHex } from "viem";
import { arbExecutorAbi } from "@arb/contracts-sdk";
import { FIXTURE_CHAIN_ID, USER } from "../src/fixture.ts";
import { URLS } from "../src/stack.ts";
import { injectedWalletScript } from "../src/wallet.ts";
import { formatUsd } from "../../apps/web/src/lib/format.ts";
import { frontRunToMinProfit, publicClient, userExecutor, whaleApprovals, whaleDumpOnSushi } from "./chain-helpers.ts";

/**
 * P7.1: the 11-step scenario on the real stack (API + worker + dashboard) and the local DEX fixture chain.
 * One browser page for the whole story: connect → discrepancy → detection → estimate → eth_call simulation →
 * the user signs → swaps + on-chain min-profit check → success, then the atomic-revert variant → records → UI.
 */
test.describe.configure({ mode: "serial" });

let page: Page;
let frontRun = false;

interface ApiOpp {
  id: string;
  status: string;
  netProfitUsd: string | null;
  blockNumber: string;
}
const isApiOpp = (o: unknown): o is ApiOpp =>
  typeof o === "object" && o !== null && "id" in o && "status" in o && "blockNumber" in o && "netProfitUsd" in o;

/** An ACTIVE opportunity priced after `afterBlock` (the engine keeps one row per route and refreshes it). */
async function activeOpportunity(afterBlock = 0n): Promise<ApiOpp> {
  let found: ApiOpp | undefined;
  await expect
    .poll(
      async () => {
        const r: unknown = await (await fetch(`${URLS.api}/api/v1/opportunities?chainId=${FIXTURE_CHAIN_ID}`)).json();
        const items =
          typeof r === "object" && r !== null && "items" in r && Array.isArray(r.items) ? r.items.filter(isApiOpp) : [];
        found = items.find((o) => o.status === "ACTIVE" && BigInt(o.blockNumber) > afterBlock);
        return !!found;
      },
      { timeout: 90_000, intervals: [1_000] },
    )
    .toBe(true);
  return found!;
}

async function txHashOnPage(): Promise<Hex> {
  // "Transaction 0x…" (a link when the network has an explorer; plain text on the fixture chain).
  const text = (await page.getByText(/^Transaction 0x[0-9a-f]{64}$/).textContent()) ?? "";
  const hash = text.replace("Transaction", "").trim();
  if (!isHex(hash)) throw new Error("no tx hash on the page");
  return hash;
}

test.beforeAll(async ({ browser }) => {
  await whaleApprovals();
  page = await browser.newPage();
  // Browser console → e2e/.stack-logs/browser.log (with the service logs, for CI artifacts).
  mkdirSync(join(import.meta.dirname, "../.stack-logs"), { recursive: true });
  const browserLog = createWriteStream(join(import.meta.dirname, "../.stack-logs/browser.log"));
  page.on("console", (m) => browserLog.write(`[${m.type()}] ${m.text()}\n`));
  page.on("pageerror", (e) => browserLog.write(`[pageerror] ${e.message}\n`));
  await page.addInitScript({
    content: injectedWalletScript({ rpcUrl: URLS.rpc, account: USER, chainId: FIXTURE_CHAIN_ID }),
  });
  await page.exposeFunction("__e2eBeforeSend", async (tx: { to?: string; data?: string }) => {
    const executor = await userExecutor();
    if (!frontRun || !executor || tx.to?.toLowerCase() !== executor.toLowerCase() || !tx.data || !isHex(tx.data))
      return;
    frontRun = false;
    await frontRunToMinProfit({ to: executor, data: tx.data });
  });
});
test.afterAll(async () => page?.close());

test("1. connect the wallet and sign in with Ethereum", async () => {
  await page.goto("/");
  await page.getByTestId("rk-connect-button").click();
  await page.getByRole("button", { name: "Browser Wallet" }).click();
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText(/Signed in 0xf39F/)).toBeVisible();
});

let firstOpp: ApiOpp;
let firstTradeBlock = 0n;
test("2-4. a whale swap creates a discrepancy; the engine detects it and the backend estimates net profit", async () => {
  await whaleDumpOnSushi("50");
  firstOpp = await activeOpportunity();
  expect(Number(firstOpp.netProfitUsd)).toBeGreaterThan(0); // float-ok: assertion only
  await page.goto("/opportunities");
  const table = page.getByRole("table", { name: "Opportunities" });
  const row = table.getByRole("row").filter({ hasText: formatUsd(firstOpp.netProfitUsd) });
  await expect(row).toBeVisible();
  await expect(row.getByText("ESTIMATED")).toBeVisible();
  await expect(row.getByText("Local DEX fixture (anvil)")).toBeVisible();
});

test("5-8. simulate with eth_call, the user signs, the contract swaps and verifies min profit", async () => {
  const table = page.getByRole("table", { name: "Opportunities" });
  await table
    .getByRole("row")
    .filter({ hasText: formatUsd(firstOpp.netProfitUsd) })
    .getByRole("link", { name: "Trade" })
    .click();
  await expect(page).toHaveURL(/\/terminal\?opportunity=/);

  // One-time executor (the user owns it; signed from the wallet).
  await page.getByRole("button", { name: "Create my executor (one-time)" }).click();
  await expect(page.getByText(/^Executor 0x/)).toBeVisible({ timeout: 60_000 });

  await page.getByRole("button", { name: "Simulate" }).click();
  const review = page.getByRole("region", { name: "What you're about to sign" });
  await expect(review.getByText("SIMULATED", { exact: true }).first()).toBeVisible();
  await expect(review.getByText(/the contract reverts unless profit ≥/)).toBeVisible();
  await review.getByRole("button", { name: "Sign" }).click();
  await expect(page.getByText(/Confirmed in block/)).toBeVisible({ timeout: 60_000 });

  const hash = await txHashOnPage();
  const [receipt, tx] = await Promise.all([
    publicClient.getTransactionReceipt({ hash }),
    publicClient.getTransaction({ hash }),
  ]);
  expect(receipt.status).toBe("success");
  firstTradeBlock = receipt.blockNumber;
  const call = decodeFunctionData({ abi: arbExecutorAbi, data: tx.input });
  expect(call.functionName).toBe("executeArb");
  const minProfit = call.args[2] as bigint; // oxlint-disable-line typescript/no-unsafe-type-assertion -- executeArb(route, amountIn, minProfit, …)
  const event = receipt.logs
    .map((l) => {
      try {
        return decodeEventLog({ abi: arbExecutorAbi, data: l.data, topics: l.topics });
      } catch {
        return null;
      }
    })
    .find((e) => e?.eventName === "ArbExecuted");
  expect(event).toBeTruthy();
  const args = event!.args as { amountIn: bigint; amountOut: bigint; profit: bigint }; // oxlint-disable-line typescript/no-unsafe-type-assertion -- ArbExecuted
  expect(args.amountOut - args.amountIn).toBe(args.profit); // Balancer fee is 0 on the fixture
  expect(args.profit >= minProfit).toBe(true); // step 8: the contract's own check held
});

test("10-11. the backend records the execution and the UI shows the realized profit", async () => {
  await page.goto("/history");
  const table = page.getByRole("table", { name: "Transactions" });
  await expect
    .poll(
      async () => {
        await page.reload();
        return table.getByText("REALIZED").count();
      },
      { timeout: 60_000, intervals: [2_000] },
    )
    .toBeGreaterThan(0);
  const row = table.getByRole("row").filter({ hasText: "CONFIRMED" });
  await expect(row.getByText(/WETH \(\$/)).toBeVisible();
});

test("9. variant: a raised minimum profit makes the contract revert atomically when the price moves", async () => {
  await whaleDumpOnSushi("50");
  const opp = await activeOpportunity(firstTradeBlock);
  await page.goto(`/terminal?opportunity=${opp.id}`);
  await expect(page.getByText(/^Executor 0x/)).toBeVisible({ timeout: 60_000 });
  // Raise the floor close to the estimate (97%): enforced on-chain as the contract's minProfit.
  const floor = ((Number(opp.netProfitUsd) * 97) / 100).toFixed(2); // float-ok: test input
  await page.getByLabel("Minimum net profit (USD)").fill(floor);
  await page.getByRole("button", { name: "Simulate" }).click();
  const review = page.getByRole("region", { name: "What you're about to sign" });
  await expect(review.getByText("SIMULATED", { exact: true }).first()).toBeVisible();

  frontRun = true; // the injected wallet runs the front-runner right before broadcasting
  await review.getByRole("button", { name: "Sign" }).click();
  await expect(page.getByText(/Reverted: .*Your capital is untouched/)).toBeVisible({ timeout: 60_000 });
  const hash = await txHashOnPage();
  expect((await publicClient.getTransactionReceipt({ hash })).status).toBe("reverted");

  await page.goto("/history");
  const table = page.getByRole("table", { name: "Transactions" });
  await expect
    .poll(
      async () => {
        await page.reload();
        return table.getByText("REVERTED").count();
      },
      { timeout: 60_000, intervals: [2_000] },
    )
    .toBeGreaterThan(0);
  await expect(table.locator('span[title*="InsufficientProfit"]')).toHaveCount(1);
});
