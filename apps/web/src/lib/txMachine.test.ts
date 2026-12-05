import { describe, expect, it } from "vitest";
import { type TxEvent, type TxPhase, txReducer, walletErrorMessage } from "./txMachine";

const run = (events: TxEvent[], from: TxPhase = { step: "idle" }) => events.reduce(txReducer, from);

describe("transaction state machine (P6.9)", () => {
  it("approve → sign → pending → confirmed", () => {
    expect(
      run([
        { type: "APPROVE_START" },
        { type: "APPROVE_SENT", hash: "0xa" },
        { type: "APPROVE_DONE" },
        { type: "SIGN_START" },
        { type: "SENT", hash: "0xb" },
        { type: "MINED", success: true, blockNumber: "7" },
      ]),
    ).toEqual({ step: "confirmed", hash: "0xb", blockNumber: "7" });
  });
  it("a revert keeps the hash and reason", () => {
    expect(
      run([
        { type: "SIGN_START" },
        { type: "SENT", hash: "0xb" },
        { type: "MINED", success: false, blockNumber: "7", reason: "min profit" },
      ]),
    ).toEqual({
      step: "reverted",
      hash: "0xb",
      reason: "min profit",
    });
  });
  it("errors record where they happened", () => {
    expect(run([{ type: "APPROVE_START" }, { type: "ERROR", error: "nope" }])).toEqual({
      step: "failed",
      error: "nope",
      at: "approve",
    });
    expect(run([{ type: "SIGN_START" }, { type: "ERROR", error: "rejected" }])).toEqual({
      step: "failed",
      error: "rejected",
      at: "sign",
    });
  });
  it("ignores out-of-order events and can retry after a failure", () => {
    expect(run([{ type: "SENT", hash: "0x1" }])).toEqual({ step: "idle" });
    expect(run([{ type: "MINED", success: true, blockNumber: "1" }], { step: "signing" })).toEqual({ step: "signing" });
    expect(run([{ type: "SIGN_START" }], { step: "failed", error: "x", at: "sign" })).toEqual({ step: "signing" });
    expect(run([{ type: "SIGN_START" }], { step: "confirmed", hash: "0x", blockNumber: "1" })).toEqual({
      step: "confirmed",
      hash: "0x",
      blockNumber: "1",
    });
    expect(run([{ type: "RESET" }], { step: "pending", hash: "0x" })).toEqual({ step: "idle" });
  });
  it("wallet errors become short messages", () => {
    expect(walletErrorMessage(new Error("User rejected the request.\nDetails: …"))).toBe(
      "Request rejected in your wallet.",
    );
    expect(walletErrorMessage(new Error("insufficient funds for gas * price + value"))).toBe(
      "Not enough native token for gas.",
    );
    expect(walletErrorMessage(new Error("execution reverted\nmore"))).toBe("execution reverted");
  });
});
