import { useState } from "react";
import type { Hash } from "viem";
import { usePublicClient } from "wagmi";
import { useToast } from "../components/ui/overlay";
import { walletErrorMessage } from "../lib/txMachine";

/** Wallet write → wait for receipt → toast. Used by executor admin actions (create, pause, revoke, withdraw). */
export function useChainTx(chainId: number | undefined) {
  const client = usePublicClient({ chainId });
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  async function run(label: string, send: () => Promise<Hash>): Promise<boolean> {
    setBusy(label);
    try {
      const hash = await send();
      toast(`${label}: submitted, waiting for confirmation…`);
      const r = await client?.waitForTransactionReceipt({ hash });
      if (r && r.status !== "success") throw new Error("transaction reverted");
      toast(`${label}: confirmed`, "good");
      return true;
    } catch (e) {
      toast(`${label}: ${walletErrorMessage(e)}`, "bad");
      return false;
    } finally {
      setBusy(null);
    }
  }
  return { run, busy };
}
