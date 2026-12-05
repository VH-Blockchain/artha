/**
 * Transaction progress state machine (P6.9): approve (optional) → sign → pending → confirmed / reverted.
 * Pure reducer so every transition is unit-tested; the Terminal drives it from wagmi results.
 */
export type TxPhase =
  | { step: "idle" }
  | { step: "approving"; hash?: string | undefined }
  | { step: "signing" }
  | { step: "pending"; hash: string }
  | { step: "confirmed"; hash: string; blockNumber: string }
  | { step: "reverted"; hash: string; reason?: string | undefined }
  | { step: "failed"; error: string; at: "approve" | "sign" | "submit" };

export type TxEvent =
  | { type: "APPROVE_START" }
  | { type: "APPROVE_SENT"; hash: string }
  | { type: "APPROVE_DONE" }
  | { type: "SIGN_START" }
  | { type: "SENT"; hash: string }
  | { type: "MINED"; success: boolean; blockNumber: string; reason?: string }
  | { type: "ERROR"; error: string }
  | { type: "RESET" };

export function txReducer(s: TxPhase, e: TxEvent): TxPhase {
  if (e.type === "RESET") return { step: "idle" };
  switch (s.step) {
    case "idle":
    case "failed":
      if (e.type === "APPROVE_START") return { step: "approving" };
      if (e.type === "SIGN_START") return { step: "signing" };
      return s;
    case "approving":
      if (e.type === "APPROVE_SENT") return { step: "approving", hash: e.hash };
      if (e.type === "APPROVE_DONE") return { step: "idle" };
      if (e.type === "ERROR") return { step: "failed", error: e.error, at: "approve" };
      return s;
    case "signing":
      if (e.type === "SENT") return { step: "pending", hash: e.hash };
      if (e.type === "ERROR") return { step: "failed", error: e.error, at: "sign" };
      return s;
    case "pending":
      if (e.type === "MINED") {
        return e.success
          ? { step: "confirmed", hash: s.hash, blockNumber: e.blockNumber }
          : { step: "reverted", hash: s.hash, reason: e.reason };
      }
      if (e.type === "ERROR") return { step: "failed", error: e.error, at: "submit" };
      return s;
    default:
      return s;
  }
}

/** Wallet errors → short user messages (a rejected signature is not an error worth alarming about). */
export function walletErrorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/user rejected|denied|rejected the request/i.test(msg)) return "Request rejected in your wallet.";
  if (/insufficient funds/i.test(msg)) return "Not enough native token for gas.";
  return msg.split("\n")[0] ?? msg;
}
