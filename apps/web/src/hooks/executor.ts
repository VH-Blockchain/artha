import { type Address, erc20Abi, zeroAddress } from "viem";
import { useAccount, useReadContract, useReadContracts } from "wagmi";
import { arbExecutorAbi, executorFactoryAbi } from "@arb/contracts-sdk";
import { maybeAddress } from "../lib/address";
import { useNetworks } from "./queries";

/** The connected user's ArbExecutor on a chain (found through ExecutorFactory.executorsOf, on-chain). */
export function useExecutor(chainId: number | undefined) {
  const { address } = useAccount();
  const networks = useNetworks();
  const net = networks.data?.items.find((n) => n.chainId === chainId);
  const factory = maybeAddress(net?.executorFactory);
  const list = useReadContract({
    address: factory,
    abi: executorFactoryAbi,
    functionName: "executorsOf",
    args: [address ?? zeroAddress],
    chainId,
    query: { enabled: !!factory && !!address },
  });
  const executor = list.data?.[0];
  const info = useReadContracts({
    contracts: executor
      ? [
          { address: executor, abi: arbExecutorAbi, functionName: "owner", chainId },
          { address: executor, abi: arbExecutorAbi, functionName: "operator", chainId },
          { address: executor, abi: arbExecutorAbi, functionName: "operatorExpiry", chainId },
          { address: executor, abi: arbExecutorAbi, functionName: "paused", chainId },
        ]
      : [],
    query: { enabled: !!executor },
  });
  const [owner, operator, expiry, paused] = info.data ?? [];
  return {
    network: net,
    factory,
    executor,
    loading: list.isLoading || info.isLoading,
    owner: owner?.result,
    operator: operator?.result,
    operatorExpiry: expiry?.result,
    paused: paused?.result,
    refetch: async () => {
      await list.refetch();
      await info.refetch();
    },
  };
}

/** Balances of several tokens for one holder in one multicall (P6.4). */
export function useTokenBalances(chainId: number | undefined, holder: Address | undefined, tokens: Address[]) {
  return useReadContracts({
    contracts: tokens.map((t) => ({
      address: t,
      abi: erc20Abi,
      functionName: "balanceOf" as const,
      args: [holder ?? zeroAddress] as const,
      chainId,
    })),
    query: { enabled: !!holder && tokens.length > 0 },
  });
}
