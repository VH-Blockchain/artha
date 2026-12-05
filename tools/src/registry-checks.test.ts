import { type Address, encodeAbiParameters, encodeFunctionResult, isAddress, isHex } from "viem";
import { MULTICALL3_ABI } from "@arb/chain";
import { describe, expect, it } from "vitest";
import { getNetwork, type NetworkConfig } from "@arb/config";
import { type ChainReader, create2PoolAddress, verifyNetwork } from "./registry-checks";
import { parseVerifyArgs } from "./verify-registry";

/** A fake chain that answers exactly what the registry claims: the "all consistent" world. */
function honestChain(net: NetworkConfig, overrides: Record<string, unknown> = {}): ChainReader {
  const answer = (address: Address, fn: string, args: readonly unknown[] = []): unknown => {
    const key = `${address}.${fn}`;
    if (key in overrides) return overrides[key];
    const dex = net.dexes.find((d) => d.factory === address || d.router === address || d.quoter === address);
    // An honest factory returns the CREATE2 address its init-code hash implies.
    if (dex && (fn === "getPair" || (fn === "getPool" && dex.type === "UNISWAP_V3"))) {
      const [a, b, fee] = args;
      const hash = dex.initCodeHash;
      if (typeof a === "string" && typeof b === "string" && isAddress(a) && isAddress(b) && isHex(hash)) {
        const type = dex.type === "UNISWAP_V2" ? "UNISWAP_V2" : "UNISWAP_V3";
        return create2PoolAddress(type, dex.factory, hash, a, b, typeof fee === "number" ? fee : 0);
      }
    }
    if (dex) {
      if (fn === "factory") return dex.factory;
      if (fn === "WETH" || fn === "WETH9") return net.wrappedNative;
      if (fn === "allPairsLength") return 10n;
      if (fn === "feeAmountTickSpacing") return 60;
    }
    for (const f of net.flashLoanProviders) {
      if (fn === "WETH" && f.contract === address) return net.wrappedNative;
      if (f.key !== "aave-v3") continue;
      if (fn === "ADDRESSES_PROVIDER" && f.contract === address) return f.addressesProvider;
      if (fn === "getPool" && f.addressesProvider === address) return f.contract;
      if (fn === "FLASHLOAN_PREMIUM_TOTAL") return 5n;
    }
    const token = net.tokens.find((t) => t.address === address);
    if (token && fn === "decimals") return token.decimals;
    if (token && fn === "symbol") return token.symbol;
    throw new Error(`execution reverted (${key})`);
  };
  return {
    getChainId: () => Promise.resolve(net.chainId),
    getCode: () => Promise.resolve("0x6080"),
    readContract: ({ address, functionName, args }) =>
      functionName === "getL1Fee" || functionName === "gasEstimateL1Component"
        ? Promise.resolve(functionName === "getL1Fee" ? 1n : [1n, 1n, 1n])
        : Promise.resolve(answer(address, functionName, args)),
    // Multicall3 aggregate3([getChainId, getBlockNumber]) → [chainId, 1]
    call: () =>
      Promise.resolve({
        data: encodeFunctionResult({
          abi: MULTICALL3_ABI,
          functionName: "aggregate3",
          result: [
            { success: true, returnData: encodeAbiParameters([{ type: "uint256" }], [BigInt(net.chainId)]) },
            { success: true, returnData: encodeAbiParameters([{ type: "uint256" }], [1n]) },
          ],
        }),
      }),
  };
}

describe("verifyNetwork", () => {
  it("catches a wrong init-code hash (CREATE2 address differs from the factory's pool)", async () => {
    const net = getNetwork(1);
    const sushi = net.dexes.find((d) => d.key === "sushiswap-v2")!;
    const wrong = {
      ...net,
      dexes: net.dexes.map((d) => (d === sushi ? { ...d, initCodeHash: `0x${"ab".repeat(32)}` } : d)),
    };
    const failed = (await verifyNetwork(wrong, honestChain(net))).filter((r) => !r.ok).map((r) => r.label);
    expect(failed).toEqual(["sushiswap-v2 initCodeHash: CREATE2(USDC/WETH) = factory's pool"]);
  });

  const eth = getNetwork(1);

  it("passes when every contract answers what the registry says", async () => {
    const results = await verifyNetwork(eth, honestChain(eth));
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.length).toBeGreaterThan(25);
  });

  it("catches a router pointing at a different factory, wrong decimals and missing code", async () => {
    const v2 = eth.dexes.find((d) => d.key === "uniswap-v2")!;
    const usdc = eth.tokens.find((t) => t.symbol === "USDC")!;
    const chain = honestChain(eth, {
      [`${v2.router}.factory`]: "0x0000000000000000000000000000000000000001",
      [`${usdc.address}.decimals`]: 18,
    });
    const realGetCode = chain.getCode.bind(chain);
    chain.getCode = ({ address }) => (address === v2.factory ? Promise.resolve("0x") : realGetCode({ address }));
    const failed = (await verifyNetwork(eth, chain)).filter((r) => !r.ok).map((r) => r.label);
    expect(failed).toEqual([
      "uniswap-v2 factory has code",
      "uniswap-v2 router.factory() = factory",
      "USDC decimals() = 6",
    ]);
  });

  it("stops after a chainId mismatch instead of reporting noise", async () => {
    const chain = { ...honestChain(eth), getChainId: () => Promise.resolve(8453) };
    const results = await verifyNetwork(eth, chain);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ ok: false, detail: "RPC answered chainId 8453" });
  });
});

describe("parseVerifyArgs", () => {
  it("parses chains and per-chain RPC overrides", () => {
    const a = parseVerifyArgs(["--chain", "1", "--rpc", "1=https://rpc.example/x?k=1"]);
    expect(a.chains).toEqual([1]);
    expect(a.rpc.get(1)).toBe("https://rpc.example/x?k=1");
  });
  it("rejects unknown chains and malformed flags", () => {
    expect(() => parseVerifyArgs(["--chain", "999"])).toThrow(/not in packages\/config\/networks/);
    expect(() => parseVerifyArgs(["--rpc", "https://x"])).toThrow(/<chainId>=<url>/);
    expect(() => parseVerifyArgs(["--bogus"])).toThrow(/unknown argument/);
  });
});
