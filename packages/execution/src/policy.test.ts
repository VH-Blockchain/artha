import { describe, expect, it } from "vitest";
import { privateRelayRequired, PUBLIC_MEMPOOL_CHAINS } from "./execute";
import { deadlineFor, MANUAL_SIGNING_WINDOW_S } from "./simulation";

describe("P7.4 MEV policies", () => {
  it("deadline: two blocks of chain time for the operator, plus the signing window for a wallet", () => {
    expect(deadlineFor(1_000n, 12_000, "operator")).toBe(1_024n); // Ethereum: 2 × 12 s
    expect(deadlineFor(1_000n, 12_000, "wallet")).toBe(1_024n + MANUAL_SIGNING_WINDOW_S);
    expect(deadlineFor(1_000n, 250, "operator")).toBe(1_001n); // sub-second blocks: at least 1 s
    expect(deadlineFor(1_000n, 2_000, "operator")).toBe(1_004n);
  });

  it("private relay: required in staging/production on public-mempool chains unless explicitly allowed", () => {
    expect(privateRelayRequired("production", false)(1)).toBe(true);
    expect(privateRelayRequired("staging", false)(1)).toBe(true);
    expect(privateRelayRequired("production", false)(42_161)).toBe(false); // L2 sequencer: no public mempool
    expect(privateRelayRequired("production", true)(1)).toBe(false); // explicit opt-out
    expect(privateRelayRequired("development", false)(1)).toBe(false);
    expect(PUBLIC_MEMPOOL_CHAINS.has(8453)).toBe(false);
  });
});
