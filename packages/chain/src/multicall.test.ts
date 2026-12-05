import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, type Hex, parseAbi } from "viem";
import { describe, expect, it } from "vitest";
import { type CallClient, multicall, MULTICALL3_ABI } from "./multicall";

const EMPTY: Hex = "0x";
const ABI = parseAbi(["function value(uint256 x) view returns (uint256)"]);
const MC = "0xcA11bde05977b3631167028862bE2a173976CA11";
const target = (i: number) => `0x${(i + 1).toString(16).padStart(40, "0")}` as const;

/** Fake Multicall3: x → x*2; x = 13 reverts; batches over `maxBatch` calls fail as a whole. */
function fakeChain(maxBatch: number): CallClient & { batches: number[] } {
  const batches: number[] = [];
  return {
    batches,
    call: async ({ data }) => {
      const { args } = decodeFunctionData({ abi: MULTICALL3_ABI, data });
      const calls = args[0];
      batches.push(calls.length);
      if (calls.length > maxBatch) throw new Error("out of gas");
      const result = calls.map((c) => {
        const { args: a } = decodeFunctionData({ abi: ABI, data: c.callData });
        const x = a[0];
        return x === 13n
          ? { success: false, returnData: EMPTY }
          : { success: true, returnData: encodeAbiParameters([{ type: "uint256" }], [x * 2n]) };
      });
      return { data: encodeFunctionResult({ abi: MULTICALL3_ABI, functionName: "aggregate3", result }) };
    },
  };
}

describe("multicall", () => {
  const calls = Array.from({ length: 40 }, (_, i) => ({
    target: target(i),
    abi: ABI,
    functionName: "value",
    args: [BigInt(i)],
  }));

  it("returns results in order with per-call failures", async () => {
    const r = await multicall(fakeChain(100), calls, { multicall3: MC, chunkSize: 16 });
    expect(r).toHaveLength(40);
    expect(r[5]).toEqual({ ok: true, result: 10n });
    expect(r[13]).toMatchObject({ ok: false, error: "reverted" });
  });

  it("splits a chunk that fails as a whole until it fits", async () => {
    const chain = fakeChain(5);
    const r = await multicall(chain, calls, { multicall3: MC, chunkSize: 40, concurrency: 1 });
    expect(r.filter((x) => x.ok)).toHaveLength(39);
    expect(Math.max(...chain.batches.slice(1))).toBeLessThanOrEqual(40);
    expect(chain.batches[0]).toBe(40);
  });

  it("isolates a call that breaks every batch it is in", async () => {
    const chain: CallClient = { call: async () => Promise.reject(new Error("node error")) };
    const r = await multicall(chain, calls.slice(0, 3), { multicall3: MC });
    expect(r.every((x) => !x.ok && x.error.includes("node error"))).toBe(true);
  });

  it("reports encoding errors without sending them", async () => {
    const r = await multicall(fakeChain(100), [{ target: target(0), abi: ABI, functionName: "nope" }], {
      multicall3: MC,
    });
    expect(r[0]).toMatchObject({ ok: false });
  });
});
