import { executorFactoryAbi } from "@arb/contracts-sdk";
import { useWriteContract } from "wagmi";
import { useChainTx } from "../../hooks/chainTx";
import { useExecutor } from "../../hooks/executor";
import { explorerAddress, shortAddress } from "../../lib/format";
import { Button, ExternalLink } from "../ui/primitives";

/** "Create my executor" (one-time, user-signed: the user becomes owner; the platform is never owner). */
export function CreateExecutorButton({ chainId, onCreated }: { chainId: number; onCreated?: () => void }) {
  const exec = useExecutor(chainId);
  const { writeContractAsync } = useWriteContract();
  const { run, busy } = useChainTx(chainId);
  const factory = exec.factory;
  if (!factory) return <p className="text-sm text-warn">No ExecutorFactory is deployed on this network yet.</p>;
  return (
    <Button
      disabled={!!busy}
      onClick={() =>
        void run("Create executor", () =>
          writeContractAsync({ address: factory, abi: executorFactoryAbi, functionName: "createExecutor", chainId }),
        ).then(async (ok) => {
          if (ok) {
            await exec.refetch();
            onCreated?.();
          }
        })
      }
    >
      {busy ? "Creating…" : "Create my executor (one-time)"}
    </Button>
  );
}

export function ExecutorSummary({ chainId }: { chainId: number }) {
  const exec = useExecutor(chainId);
  if (exec.loading) return <p className="text-sm text-muted">Reading executor…</p>;
  if (!exec.executor) return <p className="text-sm text-muted">No executor on this network.</p>;
  return (
    <span className="text-sm">
      Executor{" "}
      <ExternalLink href={explorerAddress(exec.network?.explorerUrl, exec.executor)}>
        {shortAddress(exec.executor)}
      </ExternalLink>
      {exec.paused && (
        <span className="ml-2 rounded-full bg-warn/15 px-2 py-0.5 text-xs font-semibold text-warn">PAUSED</span>
      )}
    </span>
  );
}
