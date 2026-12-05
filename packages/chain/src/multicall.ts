import { type Abi, type Address, decodeFunctionResult, encodeFunctionData, type Hex, parseAbi } from "viem";

/**
 * Multicall3 batching (P2.3). One eth_call per chunk via aggregate3 with allowFailure, so one
 * reverting target never sinks the rest. If a whole chunk fails (gas / response-size limits),
 * it is split in half and retried until a single failing call is isolated.
 * All chunks of one batch read the same block (pass the pinned blockNumber).
 */
export const MULTICALL3_ABI = parseAbi([
  "struct Call3 { address target; bool allowFailure; bytes callData; }",
  "struct Result { bool success; bytes returnData; }",
  "function aggregate3(Call3[] calls) payable returns (Result[] returnData)",
]);

export interface MulticallCall {
  target: Address;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
}

/** Structural: a viem PublicClient (or an RpcPool client, or a test fake) satisfies it. */
export interface CallClient {
  call(args: { to: Address; data: Hex; blockNumber?: bigint }): Promise<{ data?: Hex | undefined }>;
}

export type MulticallResult = { ok: true; result: unknown } | { ok: false; error: string };

export interface MulticallOptions {
  /** Multicall3 address from the network registry. */
  multicall3: Address;
  /** Pin every chunk to this block (consistency, P2.2). */
  blockNumber?: bigint;
  /** Calls per aggregate3. Default 150. */
  chunkSize?: number;
  /** Chunks in flight. Default 4. */
  concurrency?: number;
}

type Encoded = { index: number; call: MulticallCall; data: Hex };

function shortError(e: unknown): string {
  const text =
    e instanceof Error
      ? "shortMessage" in e && typeof e.shortMessage === "string"
        ? e.shortMessage
        : e.message
      : String(e);
  return text.split("\n")[0] ?? "error";
}

export async function multicall(
  client: CallClient,
  calls: MulticallCall[],
  opts: MulticallOptions,
): Promise<MulticallResult[]> {
  const results: MulticallResult[] = Array.from({ length: calls.length });
  const encoded: Encoded[] = [];
  calls.forEach((call, index) => {
    try {
      const data = encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args ?? [] });
      encoded.push({ index, call, data });
    } catch (e) {
      results[index] = { ok: false, error: `encode: ${shortError(e)}` };
    }
  });

  const runChunk = async (chunk: Encoded[]): Promise<void> => {
    let raw: Hex | undefined;
    try {
      const res = await client.call({
        to: opts.multicall3,
        data: encodeFunctionData({
          abi: MULTICALL3_ABI,
          functionName: "aggregate3",
          args: [chunk.map((c) => ({ target: c.call.target, allowFailure: true, callData: c.data }))],
        }),
        ...(opts.blockNumber === undefined ? {} : { blockNumber: opts.blockNumber }),
      });
      raw = res.data;
    } catch (e) {
      if (chunk.length === 1) {
        results[chunk[0]!.index] = { ok: false, error: `multicall: ${shortError(e)}` };
        return;
      }
      const mid = chunk.length >> 1;
      await runChunk(chunk.slice(0, mid));
      await runChunk(chunk.slice(mid));
      return;
    }
    const decoded = decodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", data: raw ?? "0x" });
    decoded.forEach((r, i) => {
      const c = chunk[i]!;
      if (!r.success) {
        results[c.index] = {
          ok: false,
          error: `reverted${r.returnData === "0x" ? "" : ` (${r.returnData.slice(0, 74)})`}`,
        };
        return;
      }
      try {
        results[c.index] = {
          ok: true,
          result: decodeFunctionResult({
            abi: c.call.abi,
            functionName: c.call.functionName,
            data: r.returnData,
          }),
        };
      } catch (e) {
        results[c.index] = { ok: false, error: `decode: ${shortError(e)}` };
      }
    });
  };

  const size = Math.max(1, opts.chunkSize ?? 150);
  const chunks: Encoded[][] = [];
  for (let i = 0; i < encoded.length; i += size) chunks.push(encoded.slice(i, i + size));
  const queue = [...chunks];
  const worker = async () => {
    for (let chunk = queue.shift(); chunk; chunk = queue.shift()) {
      // oxlint-disable-next-line no-await-in-loop -- each worker drains the shared queue in turn
      await runChunk(chunk);
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? 4, chunks.length) }, worker));
  return results;
}
