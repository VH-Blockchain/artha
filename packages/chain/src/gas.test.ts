import { describe, expect, it } from "vitest";
import { estimateL1DataFee, getFeeQuote } from "./gas";

describe("getFeeQuote", () => {
  it("uses the next block's base fee and the median tip, in exact wei", async () => {
    const q = await getFeeQuote({
      getFeeHistory: async () => ({
        oldestBlock: 100n,
        baseFeePerGas: [10n, 11n, 12n, 13n, 14n, 15n], // 5 blocks + next
        gasUsedRatio: [0.5, 0.5, 0.5, 0.5, 0.5], // float-ok: provider field, unused
        reward: [[3n], [1n], [5n], [2n], [4n]],
      }),
    });
    expect(q).toEqual({ blockNumber: 104n, baseFeePerGas: 15n, maxPriorityFeePerGas: 3n, maxFeePerGas: 33n });
  });
});

describe("estimateL1DataFee", () => {
  const base = { chainId: 8453, to: "0x4200000000000000000000000000000000000006", data: "0x" } as const;
  it("is zero on L1", async () => {
    expect(await estimateL1DataFee({ readContract: async () => 1n }, { ...base, model: "none" })).toBe(0n);
  });
  it("op-stack returns getL1Fee", async () => {
    const fee = await estimateL1DataFee(
      { readContract: async (a) => (a.functionName === "getL1Fee" ? 1234n : 0n) },
      { ...base, model: "op-stack", oracle: "0x420000000000000000000000000000000000000F" },
    );
    expect(fee).toBe(1234n);
  });
  it("arbitrum multiplies L1 gas units by the L2 base fee", async () => {
    const fee = await estimateL1DataFee(
      { readContract: async () => [700n, 10_000_000n, 1n] },
      { ...base, chainId: 42161, model: "arbitrum", oracle: "0x00000000000000000000000000000000000000C8" },
    );
    expect(fee).toBe(7_000_000_000n);
  });
  it("fails loudly without an oracle address", async () => {
    await expect(estimateL1DataFee({ readContract: async () => 1n }, { ...base, model: "op-stack" })).rejects.toThrow(
      /no oracle/,
    );
  });
});
