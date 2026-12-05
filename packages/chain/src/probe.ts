import { createPublicClient, http } from "viem";
import { redactUrl } from "@arb/config";

export interface RpcProbeResult {
  url: string; // redacted
  ok: boolean;
  chainId?: number;
  blockNumber?: string; // bigint as decimal string
  latencyMs: number;
  error?: string;
}

/**
 * eth_chainId + eth_blockNumber against one endpoint. Never throws.
 * Seed of the RPC pool (P2.1): failover and lag checks build on this.
 */
export async function probeRpc(url: string, expectedChainId?: number, timeoutMs = 2_500): Promise<RpcProbeResult> {
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0); // float-ok: latency metric
  const client = createPublicClient({ transport: http(url, { timeout: timeoutMs, retryCount: 0 }) });
  try {
    const [chainId, blockNumber] = await Promise.all([client.getChainId(), client.getBlockNumber()]);
    if (expectedChainId !== undefined && chainId !== expectedChainId) {
      return {
        url: redactUrl(url),
        ok: false,
        chainId,
        blockNumber: blockNumber.toString(),
        latencyMs: ms(),
        error: `chainId mismatch: expected ${expectedChainId}, got ${chainId}`,
      };
    }
    return { url: redactUrl(url), ok: true, chainId, blockNumber: blockNumber.toString(), latencyMs: ms() };
  } catch (err) {
    const msg =
      err instanceof Error ? ((err as Error & { shortMessage?: string }).shortMessage ?? err.message) : String(err);
    return { url: redactUrl(url), ok: false, latencyMs: ms(), error: msg.split("\n")[0] ?? "error" };
  }
}
