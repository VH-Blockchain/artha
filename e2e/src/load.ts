/* oxlint-disable no-console, no-await-in-loop -- CLI; sequential whale swaps */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { maxUint256, parseUnits } from "viem";
import { artifact, clients, PLAN, WHALE } from "./fixture.ts";
import { startStack, URLS } from "./stack.ts";

/**
 * P7.8: `pnpm --filter @arb/e2e load`. Starts the stack (no dashboard) on the fixture chain with the global
 * API limit raised (the test measures capacity: every k6 client shares one IP; limiting itself is covered by
 * the API integration tests), keeps prices moving with whale swaps so the WS fan-out carries real
 * opportunity events, runs k6 (load/api-ws.k6.js) and writes the summary to e2e/.stack-logs/k6-summary.json.
 */
const stack = await startStack((m) => console.log(`[stack] ${m}`), {
  web: false,
  env: { RATE_LIMIT_MAX: "1000000", LOG_LEVEL: "warn" },
});
const out = join(import.meta.dirname, "../.stack-logs");
mkdirSync(out, { recursive: true });
const state = { running: true };
const { publicClient, wallet, chain } = clients(URLS.rpc);
const ERC20 = artifact("MockERC20").abi;
const ROUTER = artifact("MockV2Router").abi;
const send = async (address: `0x${string}`, abi: typeof ERC20, functionName: string, args: readonly unknown[]) =>
  publicClient.waitForTransactionReceipt({
    hash: await wallet.writeContract({ abi, address, functionName, args, account: WHALE, chain }),
  });
const mover = (async () => {
  for (const t of [PLAN.weth, PLAN.usdc]) await send(t, ERC20, "approve", [PLAN.sushiRouter, maxUint256]);
  let i = 0;
  while (state.running) {
    // Alternate directions so the pools oscillate and the engine keeps creating/refreshing opportunities.
    const sell = i++ % 2 === 0;
    await send(PLAN.sushiRouter, ROUTER, "swapExactTokensForTokens", [
      sell ? parseUnits("20", 18) : parseUnits("60000", 6),
      0n,
      sell ? [PLAN.weth, PLAN.usdc] : [PLAN.usdc, PLAN.weth],
      WHALE,
      maxUint256,
    ]);
    await new Promise((r) => setTimeout(r, 3_000));
  }
})();

const summary = join(out, "k6-summary.json");
const code = await new Promise<number>((resolve) => {
  const k6 = spawn(
    process.env["K6_BIN"] ?? "k6",
    [
      "run",
      "-e",
      `API=${URLS.api}`,
      "-e",
      "CHAIN=31338",
      "--summary-export",
      summary,
      join(import.meta.dirname, "../load/api-ws.k6.js"),
    ],
    { stdio: "inherit" },
  );
  k6.on("exit", (c) => resolve(c ?? 1));
});
state.running = false;
await mover.catch(() => undefined);
await stack.stop();
const s: unknown = JSON.parse(readFileSync(summary, "utf8"));
writeFileSync(join(out, "k6-exit-code"), String(code));
console.log(`k6 exit ${code}; summary ${summary} (${JSON.stringify(s).length} bytes)`);
process.exit(code);
