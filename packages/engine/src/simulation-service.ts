import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  decodeFunctionResult,
  encodeFunctionData,
  type Hex,
  isHex,
  parseAbi,
} from "viem";
import {
  aaveV3FlashLoanAbi,
  arbExecutorAbi,
  balancerFlashLoanAbi,
  FundingMode as FundingModeIds,
  uniswapV2AdapterAbi,
  uniswapV3AdapterAbi,
} from "@arb/contracts-sdk";
import type { FundingMode } from "./flash";

/**
 * SimulationService (P3.14): eth_call + eth_estimateGas of the real ArbExecutor.executeArb calldata at the
 * latest block (ADR-012 stage 3), giving the SIMULATED result kind. The ABI is the one generated from the
 * contracts (@arb/contracts-sdk, P4.14).
 */
export const EXECUTOR_ABI = arbExecutorAbi;

/**
 * Everything executeArb can revert with: the executor's own errors, adapter and flash-module errors that
 * bubble up, plus Solidity's Error(string) / Panic(uint256).
 */
const REVERT_ABI = [
  ...arbExecutorAbi,
  ...uniswapV2AdapterAbi,
  ...uniswapV3AdapterAbi,
  ...balancerFlashLoanAbi,
  ...aaveV3FlashLoanAbi,
  ...parseAbi(["error Error(string message)", "error Panic(uint256 code)"]),
].filter((x) => x.type === "error");

/** Matches the contract enum order: USER, INTERNAL, FLASH_BALANCER, FLASH_AAVE. */
export const FUNDING_MODE_ID: Record<FundingMode | "INTERNAL", number> = FundingModeIds;

export interface ExecutorHop {
  adapterId: number;
  tokenIn: Address;
  tokenOut: Address;
  minAmountOut: bigint;
  data: Hex;
}

export interface ExecuteArbRequest {
  executor: Address;
  /** Owner or authorized operator: the eth_call runs from this address. */
  from: Address;
  startToken: Address;
  hops: readonly ExecutorHop[];
  amountIn: bigint;
  minProfit: bigint;
  deadline: bigint;
  mode: FundingMode | "INTERNAL";
  blockNumber?: bigint;
}

export function encodeExecuteArb(r: Omit<ExecuteArbRequest, "executor" | "from" | "blockNumber">): Hex {
  return encodeFunctionData({
    abi: EXECUTOR_ABI,
    functionName: "executeArb",
    args: [
      { startToken: r.startToken, hops: r.hops.map((h) => ({ ...h, adapterId: h.adapterId })) },
      r.amountIn,
      r.minProfit,
      r.deadline,
      FUNDING_MODE_ID[r.mode],
    ],
  });
}

/** Structural client: a viem PublicClient satisfies it. */
export interface SimulationClient {
  call(args: { account: Address; to: Address; data: Hex; blockNumber?: bigint }): Promise<{ data?: Hex | undefined }>;
  estimateGas(args: { account: Address; to: Address; data: Hex; blockNumber?: bigint }): Promise<bigint>;
}

export type RevertReason =
  | { kind: "custom"; name: string; args: readonly unknown[] }
  | { kind: "error"; message: string }
  | { kind: "panic"; code: bigint }
  | { kind: "unknown"; message: string };

export type SimulationResult =
  | { ok: true; resultKind: "SIMULATED"; amountOut: bigint; profit: bigint; gasEstimate: bigint }
  | { ok: false; revert: RevertReason };

/** Finds revert data anywhere in a viem error chain (RPCs nest it differently). */
function revertData(err: unknown): Hex | undefined {
  if (err instanceof BaseError) {
    const reverted = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (reverted instanceof ContractFunctionRevertedError && reverted.raw) return reverted.raw;
    let found: Hex | undefined;
    err.walk((e) => {
      const d = typeof e === "object" && e !== null && "data" in e ? e.data : undefined;
      if (isHex(d) && d.length >= 10) found = d;
      return found !== undefined;
    });
    return found;
  }
  return undefined;
}

export function parseRevert(err: unknown): RevertReason {
  const data = revertData(err);
  if (data) {
    try {
      const d = decodeErrorResult({ abi: REVERT_ABI, data });
      if (d.errorName === "Error" && typeof d.args?.[0] === "string") return { kind: "error", message: d.args[0] };
      if (d.errorName === "Panic" && typeof d.args?.[0] === "bigint") return { kind: "panic", code: d.args[0] };
      return { kind: "custom", name: d.errorName, args: d.args ?? [] };
    } catch {
      return { kind: "unknown", message: `unrecognized revert data ${data.slice(0, 10)}` };
    }
  }
  const msg = err instanceof BaseError ? err.shortMessage : err instanceof Error ? err.message : String(err);
  return { kind: "unknown", message: msg };
}

export class SimulationService {
  constructor(private readonly client: SimulationClient) {}

  async simulate(r: ExecuteArbRequest): Promise<SimulationResult> {
    const data = encodeExecuteArb(r);
    const at = r.blockNumber === undefined ? {} : { blockNumber: r.blockNumber };
    try {
      const res = await this.client.call({ account: r.from, to: r.executor, data, ...at });
      if (!res.data || res.data === "0x")
        return { ok: false, revert: { kind: "unknown", message: "empty return data" } };
      const [amountOut, profit] = decodeFunctionResult({
        abi: EXECUTOR_ABI,
        functionName: "executeArb",
        data: res.data,
      });
      const gasEstimate = await this.client.estimateGas({ account: r.from, to: r.executor, data, ...at });
      return { ok: true, resultKind: "SIMULATED", amountOut, profit, gasEstimate };
    } catch (err) {
      return { ok: false, revert: parseRevert(err) };
    }
  }
}
