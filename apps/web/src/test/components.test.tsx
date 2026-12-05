import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SimulationResult } from "@arb/shared";
import { FundingModeSelector } from "../components/domain/FundingModeSelector";
import { SignReviewPanel } from "../components/domain/SignReviewPanel";
import { ResultKindBadge } from "../components/ui/badges";

const sim: SimulationResult = {
  opportunityId: "6f1c2b0e-1d2a-4c3b-9e8f-0a1b2c3d4e5f",
  resultKind: "SIMULATED",
  blockNumber: "1",
  amountIn: "1000000",
  expectedOut: "1010000",
  netProfit: "5000",
  netProfitUsd: "0.005",
  minProfit: "2500",
  breakdown: { gasCostNative: "1000000000000000" },
  route: [],
  fundingOptions: [],
  txRequest: {
    chainId: 1,
    from: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    to: "0x3333333333333333333333333333333333333333",
    data: "0x",
    value: "0",
    gas: "1",
    maxFeePerGas: "1",
    maxPriorityFeePerGas: "1",
  },
};
const props = {
  sim,
  routeLabel: "USDC → WETH → USDC",
  token: "USDC",
  decimals: 6,
  capitalLabel: "flash loan",
  needsApproval: false,
  stale: false,
  isDemo: false,
  nativeSymbol: "ETH",
  busy: false,
  onResimulate: () => undefined,
  onCancel: () => undefined,
};

describe("result-kind badges (P6.2)", () => {
  it("each kind is labeled and explained", () => {
    render(
      <>
        <ResultKindBadge kind="ESTIMATED" />
        <ResultKindBadge kind="SIMULATED" />
        <ResultKindBadge kind="REALIZED" />
        <ResultKindBadge kind="DEMO" />
      </>,
    );
    expect(screen.getByText("ESTIMATED").getAttribute("title")).toMatch(/estimate/i);
    expect(screen.getByText("SIMULATED").getAttribute("title")).toMatch(/eth_call/);
    expect(screen.getByText("REALIZED").getAttribute("title")).toMatch(/receipt/);
    expect(screen.getByText("🧪 DEMO").getAttribute("title")).toMatch(/cannot be executed/);
  });
});

describe("SignReviewPanel", () => {
  it("always shows minimum profit, worst case and the disclaimer; Sign calls back", () => {
    const onSign = vi.fn();
    render(<SignReviewPanel {...props} onSign={onSign} />);
    expect(screen.getByText(/profit ≥ 0.0025 USDC/)).toBeTruthy();
    expect(screen.getByText(/gas ≈ 0.001 ETH/)).toBeTruthy();
    expect(screen.getByText(/Profit is not guaranteed/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sign" }));
    expect(onSign).toHaveBeenCalledOnce();
  });
  it("stale → Re-simulate instead of Sign; demo → never signs", () => {
    const { rerender } = render(<SignReviewPanel {...props} stale onSign={() => undefined} />);
    expect(screen.queryByRole("button", { name: "Sign" })).toBeNull();
    expect(screen.getByRole("button", { name: /Re-simulate/ })).toBeTruthy();
    rerender(<SignReviewPanel {...props} isDemo onSign={() => undefined} />);
    expect(screen.getByRole("button", { name: /Demo only/ })).toHaveProperty("disabled", true);
  });
  it("without a transaction request (no executor) Sign is disabled", () => {
    render(<SignReviewPanel {...props} sim={{ ...sim, txRequest: null }} onSign={() => undefined} />);
    expect(screen.getByRole("button", { name: "Sign" })).toHaveProperty("disabled", true);
  });
  it("shows the two-step approval when needed", () => {
    render(<SignReviewPanel {...props} needsApproval onSign={() => undefined} />);
    expect(screen.getByText(/Step 1 of 2 · Approve exactly 1 USDC/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Approve & sign" })).toBeTruthy();
  });
});

describe("FundingModeSelector", () => {
  it("keeps unavailable modes visible, disabled, with the reason", () => {
    render(
      <FundingModeSelector
        value="FLASH_BALANCER"
        onChange={() => undefined}
        execution="MANUAL"
        values={{ token: "USDC", amountIn: "1" }}
        options={[
          { mode: "USER", available: false, reason: "INSUFFICIENT_BALANCE" },
          { mode: "INTERNAL", available: true },
          { mode: "FLASH_BALANCER", available: true, fee: "0" },
          { mode: "FLASH_AAVE", available: false, reason: "PROVIDER_NOT_ON_NETWORK" },
        ]}
      />,
    );
    expect(screen.getByRole("radio", { name: /Use my wallet/ })).toHaveProperty("disabled", true);
    expect(screen.getByText("Not enough USDC in your wallet for this trade size.")).toBeTruthy();
    expect(screen.getByText("This flash-loan provider isn't configured on this network.")).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Balancer/ })).toHaveProperty("checked", true);
  });
  it("automated execution never offers the wallet", () => {
    render(<FundingModeSelector value="INTERNAL" onChange={() => undefined} execution="AUTOMATED" values={{}} />);
    expect(screen.getByRole("radio", { name: /Use my wallet/ })).toHaveProperty("disabled", true);
  });
});
