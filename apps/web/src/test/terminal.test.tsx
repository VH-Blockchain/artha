import { fireEvent, screen, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { decodeFunctionData, erc20Abi } from "viem";
import { describe, expect, it } from "vitest";
import type { SimulationResult } from "@arb/shared";
import { EXECUTOR, fakeNode } from "./chain";
import { opportunity, trade, WETH } from "./fixtures";
import { API, server } from "./msw";
import { mockConfig, renderApp, TEST_ACCOUNT } from "./render";
import { signedIn } from "./session";

const opp = opportunity();
const EXEC_DATA = "0xdeadbeef";

function simulation(over: Partial<SimulationResult> = {}): SimulationResult {
  return {
    opportunityId: opp.id,
    resultKind: "SIMULATED",
    blockNumber: "21000001",
    amountIn: opp.amountIn,
    expectedOut: opp.expectedOut,
    netProfit: "8000000000000000",
    netProfitUsd: "24.4",
    minProfit: "4000000000000000",
    breakdown: { gasCostNative: "2500000000000000" },
    route: opp.route.map(({ hopIndex, pool, amountIn, expectedOut, minOut }) => ({
      hopIndex,
      pool,
      amountIn,
      expectedOut,
      minOut,
    })),
    onchain: { ok: true, amountOut: opp.expectedOut, profit: "8000000000000000" },
    fundingOptions: [
      { mode: "USER", available: true },
      { mode: "INTERNAL", available: false, reason: "INSUFFICIENT_EXECUTOR_BALANCE" },
      { mode: "FLASH_BALANCER", available: true, fee: "0", feeSource: "onchain", gasOverhead: "100000" },
      { mode: "FLASH_AAVE", available: false, reason: "PROVIDER_NOT_ON_NETWORK" },
    ],
    txRequest: {
      chainId: 1,
      from: TEST_ACCOUNT,
      to: EXECUTOR,
      data: EXEC_DATA,
      value: "0",
      gas: "400000",
      maxFeePerGas: "30000000000",
      maxPriorityFeePerGas: "1000000000",
    },
    ...over,
  };
}

async function setup(opts: { revert?: boolean; sim?: SimulationResult } = {}) {
  const node = fakeNode({ owner: TEST_ACCOUNT, ...(opts.revert ? { revert: true } : {}) });
  const calls: { simulate: unknown[]; execute: unknown[]; attach: unknown[] } = {
    simulate: [],
    execute: [],
    attach: [],
  };
  const sim = opts.sim ?? simulation();
  server.use(
    node.handler,
    http.post(`${API}/opportunities/:id/simulate`, async ({ request }) => {
      calls.simulate.push(await request.json());
      return HttpResponse.json(sim);
    }),
    http.post(`${API}/arbitrage/execute`, async ({ request }) => {
      calls.execute.push(await request.json());
      return HttpResponse.json({
        kind: "manual",
        trade: trade({ status: "PENDING_SIGNATURE", transactions: [], profit: null }),
        txRequest: sim.txRequest,
        simulation: sim,
      });
    }),
    http.patch(`${API}/trades/:id`, async ({ request }) => {
      calls.attach.push(await request.json());
      return HttpResponse.json(trade({ status: "SUBMITTED", profit: null }));
    }),
  );
  const config = mockConfig();
  await signedIn(config, TEST_ACCOUNT);
  renderApp(`/terminal?opportunity=${opp.id}`, { config });
  return { node, calls };
}

describe("Trading Terminal (P6.9): manual execution through the wallet", () => {
  it("simulate → review (min profit, worst case, disclaimer) → sign → confirmed with explorer link", async () => {
    const { node, calls } = await setup();
    const simulate = await screen.findByRole("button", { name: "Simulate" });
    await screen.findByText(/^Executor/); // executor found on-chain (ExecutorFactory.executorsOf)
    fireEvent.click(simulate);

    const review = await screen.findByRole("region", { name: "What you're about to sign" });
    expect(within(review).getByText("SIMULATED")).toBeTruthy();
    expect(within(review).getByText(/reverts unless profit ≥ 0.004 WETH/)).toBeTruthy();
    expect(within(review).getByText(/you pay gas ≈ 0.0025 ETH/)).toBeTruthy();
    expect(within(review).getByText(/Profit is not guaranteed/)).toBeTruthy();
    expect(calls.simulate[0]).toMatchObject({
      amountIn: opp.amountIn,
      fundingMode: "FLASH_BALANCER",
      maxSlippageBps: 50,
      executorAddress: EXECUTOR,
    });

    fireEvent.click(within(review).getByRole("button", { name: "Sign" }));
    expect(await screen.findByText(/Confirmed in block/, {}, { timeout: 5_000 })).toBeTruthy();
    expect(node.state.sent).toHaveLength(1);
    expect(node.state.sent[0]).toMatchObject({ to: EXECUTOR, data: EXEC_DATA });
    expect(calls.execute[0]).toMatchObject({
      opportunityId: opp.id,
      mode: "MANUAL",
      fundingMode: "FLASH_BALANCER",
      executorAddress: EXECUTOR,
    });
    expect(calls.attach[0]).toEqual({ txHash: node.state.sent[0]?.hash });
    expect(screen.getByRole("link", { name: node.state.sent[0]!.hash }).getAttribute("href")).toBe(
      `https://etherscan.io/tx/${node.state.sent[0]!.hash}`,
    );
  });

  it("wallet funding approves exactly the trade amount first (never unlimited by default)", async () => {
    const { node } = await setup();
    await screen.findByRole("button", { name: "Simulate" });
    await screen.findByText(/^Executor/);
    fireEvent.click(screen.getByRole("radio", { name: /Use my wallet/ }));
    fireEvent.click(screen.getByRole("button", { name: "Simulate" }));
    const review = await screen.findByRole("region", { name: "What you're about to sign" });
    expect(within(review).getByText(/Approve exactly 1 WETH for your executor/)).toBeTruthy();
    fireEvent.click(within(review).getByRole("button", { name: "Approve & sign" }));
    expect(await screen.findByText(/Confirmed in block/, {}, { timeout: 5_000 })).toBeTruthy();
    expect(node.state.sent).toHaveLength(2);
    const approve = decodeFunctionData({ abi: erc20Abi, data: node.state.sent[0]!.data });
    expect(node.state.sent[0]!.to.toLowerCase()).toBe(WETH.address.toLowerCase());
    expect(approve).toEqual({ functionName: "approve", args: [EXECUTOR, 10n ** 18n] });
  });

  it("unlimited approval requires an explicit warning confirmation", async () => {
    await setup();
    await screen.findByRole("button", { name: "Simulate" });
    await screen.findByText(/^Executor/);
    fireEvent.click(screen.getByRole("radio", { name: /Use my wallet/ }));
    fireEvent.click(screen.getByRole("button", { name: "Simulate" }));
    await screen.findByRole("region", { name: "What you're about to sign" });
    fireEvent.click(screen.getByRole("checkbox", { name: /Approve unlimited/ }));
    const warn = screen.getByRole("alertdialog", { name: "Unlimited approval warning" });
    expect(within(warn).getByText(/could drain this token/)).toBeTruthy();
    fireEvent.click(within(warn).getByRole("button", { name: "Approve exactly" }));
    expect(screen.getByRole("checkbox", { name: /Approve unlimited/ })).toHaveProperty("checked", false);
  });

  it("a reverted transaction is reported as reverted (gas spent, capital untouched)", async () => {
    await setup({ revert: true });
    await screen.findByRole("button", { name: "Simulate" });
    await screen.findByText(/^Executor/);
    fireEvent.click(screen.getByRole("button", { name: "Simulate" }));
    const review = await screen.findByRole("region", { name: "What you're about to sign" });
    fireEvent.click(within(review).getByRole("button", { name: "Sign" }));
    expect(await screen.findByText(/Reverted: .*Your capital is untouched/, {}, { timeout: 5_000 })).toBeTruthy();
  });

  it("changing inputs after simulating makes the result stale: Sign is replaced by Re-simulate", async () => {
    await setup();
    await screen.findByRole("button", { name: "Simulate" });
    await screen.findByText(/^Executor/);
    fireEvent.click(screen.getByRole("button", { name: "Simulate" }));
    const review = await screen.findByRole("region", { name: "What you're about to sign" });
    fireEvent.change(screen.getByLabelText("Amount (WETH)"), { target: { value: "0.5" } });
    expect(within(review).queryByRole("button", { name: "Sign" })).toBeNull();
    expect(within(review).getByRole("button", { name: "Re-simulate (result is stale)" })).toBeTruthy();
  });

  it("an on-chain revert in simulation blocks signing", async () => {
    await setup({ sim: simulation({ onchain: { ok: false, revert: "ProfitTooLow" } }) });
    await screen.findByRole("button", { name: "Simulate" });
    await screen.findByText(/^Executor/);
    fireEvent.click(screen.getByRole("button", { name: "Simulate" }));
    expect(await screen.findByText(/on-chain simulation reverted/)).toBeTruthy();
  });

  it("form validation blocks simulation of an invalid amount", async () => {
    await setup();
    const amount = await screen.findByLabelText("Amount (WETH)");
    fireEvent.change(amount, { target: { value: "0" } });
    expect(await screen.findByText("Amount must be greater than 0")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Simulate" })).toHaveProperty("disabled", true);
  });
});
