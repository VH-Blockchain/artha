import { type Address, type Hex, parseAbi, type PublicClient, serializeTransaction } from "viem";

/**
 * Gas oracle (P2.4). All values in wei, bigint (golden rule 1).
 *
 * L2 transactions also pay for posting their data to L1, and that part is often larger than the L2
 * execution gas. It is charged differently per stack, so it comes from the network registry:
 *  - op-stack (Base, Optimism): separate fee, GasPriceOracle.getL1Fee(unsigned RLP tx)
 *  - arbitrum: folded into gasUsed; NodeInterface.gasEstimateL1Component(to, false, data)
 *    returns the extra L2 gas units, times the L2 base fee = wei. (NodeInterface is virtual:
 *    eth_call only, never from a contract.)
 */
export interface FeeQuote {
  blockNumber: bigint;
  /** Base fee expected for the next block. */
  baseFeePerGas: bigint;
  /** Tip at the requested percentile over recent blocks. */
  maxPriorityFeePerGas: bigint;
  /** baseFee × headroom + tip: the max we'd sign. */
  maxFeePerGas: bigint;
}

export interface FeeQuoteOptions {
  /** Blocks of history for the tip. Default 5. */
  blocks?: number;
  /** Reward percentile for the tip. Default 50. */
  percentile?: number;
  /** Headroom on the base fee for maxFeePerGas, in bps. Default 20000 (2×). */
  baseFeeHeadroomBps?: bigint;
}

export async function getFeeQuote(
  client: Pick<PublicClient, "getFeeHistory">,
  opts: FeeQuoteOptions = {},
): Promise<FeeQuote> {
  const percentile = opts.percentile ?? 50;
  const history = await client.getFeeHistory({
    blockCount: opts.blocks ?? 5,
    blockTag: "latest",
    rewardPercentiles: [percentile],
  });
  // baseFeePerGas has blockCount + 1 entries: the last one is the next block's base fee.
  const baseFeePerGas = history.baseFeePerGas.at(-1) ?? 0n;
  const tips = (history.reward ?? []).map((r) => r[0] ?? 0n).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const maxPriorityFeePerGas = tips.length ? tips[tips.length >> 1]! : 0n;
  const headroom = opts.baseFeeHeadroomBps ?? 20_000n;
  return {
    blockNumber: history.oldestBlock + BigInt(history.baseFeePerGas.length) - 2n,
    baseFeePerGas,
    maxPriorityFeePerGas,
    maxFeePerGas: (baseFeePerGas * headroom) / 10_000n + maxPriorityFeePerGas,
  };
}

export const OP_GAS_PRICE_ORACLE_ABI = parseAbi(["function getL1Fee(bytes _data) view returns (uint256)"]);
// Declared `view` here although the docs list it as payable: NodeInterface is only reachable via
// eth_call (never a transaction), and viem's readContract accepts view/pure functions only.
export const ARB_NODE_INTERFACE_ABI = parseAbi([
  "function gasEstimateL1Component(address to, bool contractCreation, bytes data) view returns (uint64 gasEstimateForL1, uint256 baseFee, uint256 l1BaseFeeEstimate)",
]);

export type L1DataFeeModel = "none" | "op-stack" | "arbitrum";

export interface L1FeeRequest {
  model: L1DataFeeModel;
  /** GasPriceOracle (op-stack) or NodeInterface (arbitrum) from the registry. */
  oracle?: Address;
  chainId: number;
  to: Address;
  data: Hex;
  blockNumber?: bigint;
}

/** Structural read client: a viem PublicClient satisfies it. */
export interface ReadClient {
  readContract(args: {
    address: Address;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
    blockNumber?: bigint;
  }): Promise<unknown>;
}

/** Wei the transaction pays for L1 data, on top of L2 execution gas. 0 on L1. */
export async function estimateL1DataFee(client: ReadClient, req: L1FeeRequest): Promise<bigint> {
  if (req.model === "none") return 0n;
  if (!req.oracle)
    throw new Error(`chain ${req.chainId}: l1DataFee=${req.model} but no oracle address in the registry`);
  const at = req.blockNumber === undefined ? {} : { blockNumber: req.blockNumber };
  if (req.model === "op-stack") {
    // Unsigned EIP-1559 tx with representative non-zero fields: the oracle sizes the compressed RLP.
    const unsigned = serializeTransaction({
      type: "eip1559",
      chainId: req.chainId,
      to: req.to,
      data: req.data,
      nonce: 1_000,
      gas: 1_000_000n,
      maxFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 1_000_000n,
      value: 0n,
    });
    const fee = await client.readContract({
      ...at,
      address: req.oracle,
      abi: OP_GAS_PRICE_ORACLE_ABI,
      functionName: "getL1Fee",
      args: [unsigned],
    });
    if (typeof fee !== "bigint") throw new Error(`getL1Fee returned ${String(fee)}`);
    return fee;
  }
  const res = await client.readContract({
    ...at,
    address: req.oracle,
    abi: ARB_NODE_INTERFACE_ABI,
    functionName: "gasEstimateL1Component",
    args: [req.to, false, req.data],
  });
  if (!Array.isArray(res) || typeof res[0] !== "bigint" || typeof res[1] !== "bigint") {
    throw new Error(`gasEstimateL1Component returned ${String(res)}`);
  }
  return res[0] * res[1]; // extra L2 gas units for L1 data × L2 base fee = wei
}
