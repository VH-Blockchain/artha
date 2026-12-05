import { getNetwork, rpcUrlsFor } from "@arb/config";
import { RpcPool, type RpcPoolOptions } from "./rpc-pool";

/**
 * One RpcPool per chain from RPC_URLS_<chainId> (priority = list order). Throws with the variable
 * name to set when the chain has no endpoints, so callers fail fast with an actionable message.
 */
export function createRpcPool(
  chainId: number,
  source: NodeJS.ProcessEnv = process.env,
  opts: Omit<RpcPoolOptions, "chainId" | "endpoints"> = {},
): RpcPool {
  getNetwork(chainId); // unknown chain → throws
  const urls = rpcUrlsFor(chainId, source);
  if (urls.length === 0) throw new Error(`no RPC endpoints for chain ${chainId}: set RPC_URLS_${chainId} in .env`);
  return new RpcPool({ chainId, endpoints: urls, ...opts });
}
