import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as sdk from "./index";

const out = join(import.meta.dirname, "../../../contracts/out");
const pairs = [
  ["ArbExecutor", sdk.arbExecutorAbi],
  ["ExecutorFactory", sdk.executorFactoryAbi],
  ["UniswapV2Adapter", sdk.uniswapV2AdapterAbi],
  ["UniswapV3Adapter", sdk.uniswapV3AdapterAbi],
  ["BalancerFlashLoan", sdk.balancerFlashLoanAbi],
  ["AaveV3FlashLoan", sdk.aaveV3FlashLoanAbi],
] as const;

describe("generated ABIs", () => {
  it.skipIf(!existsSync(out))("match a fresh forge build (else run pnpm --filter @arb/contracts export-abis)", () => {
    for (const [name, abi] of pairs) {
      const artifact: unknown = JSON.parse(readFileSync(join(out, `${name}.sol`, `${name}.json`), "utf8"));
      expect(artifact, name).toMatchObject({ abi });
      const built = typeof artifact === "object" && artifact !== null && "abi" in artifact ? artifact.abi : null;
      expect(Array.isArray(built) ? built.length : -1, name).toBe(abi.length);
    }
  });

  it("exposes executeArb with the route tuple and the FundingMode enum order", () => {
    const fn = sdk.arbExecutorAbi.find((x) => x.type === "function" && x.name === "executeArb");
    expect(fn?.inputs.map((i) => i.name)).toEqual(["route", "amountIn", "minProfit", "deadline", "mode"]);
    expect(sdk.FundingMode).toEqual({ USER: 0, INTERNAL: 1, FLASH_BALANCER: 2, FLASH_AAVE: 3 });
  });
});
