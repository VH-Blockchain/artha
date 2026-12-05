import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Address,
  decodeAbiParameters,
  encodeAbiParameters,
  encodeFunctionData,
  encodeFunctionResult,
  type Hex,
  toFunctionSelector,
  createPublicClient,
  http,
} from "viem";
import { describe, expect, it } from "vitest";
import { getNetwork } from "@arb/config";
import { ERC20_ABI, TRANSFER_PROBE_ABI } from "./abis";
import { sortTokens, tokenPairs } from "./base";
import { HOP_GAS } from "./encoding";
import { createAdaptersForNetwork, factoryRefs, stableTokens } from "./factory";
import { derivePrices } from "./prices";
import {
  BLACKLIST_SELECTORS,
  codeHasSelector,
  EIP1967_IMPLEMENTATION_SLOT,
  type SafetyClient,
  TokenSafetyService,
} from "./token-safety";
import { TRANSFER_PROBE_RUNTIME } from "./transfer-probe";
import type { PoolMeta, PoolState } from "./types";
import { UniswapV2Adapter } from "./uniswap-v2";
import { compressTick, pipsToBps, UniswapV3Adapter } from "./uniswap-v3";
import { validatePools } from "./validation";

const WETH: Address = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const USDC: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const WBTC: Address = "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599";
const E18 = 10n ** 18n;

const v2 = (
  address: Address,
  token0: Address,
  token1: Address,
  d0: number,
  d1: number,
  r0: bigint,
  r1: bigint,
): PoolState => ({
  kind: "V2",
  pool: {
    chainId: 1,
    dexKey: "uniswap-v2",
    type: "UNISWAP_V2",
    address,
    token0,
    token1,
    decimals0: d0,
    decimals1: d1,
    feeBps: 30,
  },
  blockNumber: 1n,
  reserve0: r0,
  reserve1: r1,
});

// USDC < WETH, WBTC < WETH by address.
const usdcWeth = v2(
  "0x0000000000000000000000000000000000000001",
  USDC,
  WETH,
  6,
  18,
  30_000_000n * 10n ** 6n,
  10_000n * E18,
);
const thinUsdcWeth = v2("0x0000000000000000000000000000000000000002", USDC, WETH, 6, 18, 1_000n * 10n ** 6n, 1n * E18); // $1000/ETH, shallow
const wbtcWeth = v2("0x0000000000000000000000000000000000000003", WBTC, WETH, 8, 18, 100n * 10n ** 8n, 2_000n * E18); // 20 ETH/BTC

describe("token pairs", () => {
  it("sorts like Uniswap and enumerates each unordered pair once", () => {
    expect(sortTokens(WETH, USDC)).toEqual([USDC, WETH]);
    const WETH_LOWER: Address = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
    const pairs = tokenPairs([WETH, USDC, WBTC, WETH_LOWER]);
    expect(pairs).toHaveLength(3);
    for (const [a, b] of pairs) expect(BigInt(a) < BigInt(b)).toBe(true);
  });
});

describe("derivePrices", () => {
  it("anchors stables at $1, uses the deepest pool, and chains through WETH", () => {
    const p = derivePrices([thinUsdcWeth, usdcWeth, wbtcWeth], [USDC]);
    expect(p.get(USDC.toLowerCase())).toBe(E18);
    expect(p.get(WETH.toLowerCase())).toBe(3_000n * E18); // deep pool wins over the $1000 thin one
    expect(p.get(WBTC.toLowerCase())).toBe(60_000n * E18); // 20 ETH × $3000, second pass
  });

  it("leaves tokens with no path to a stable unpriced", () => {
    expect(derivePrices([wbtcWeth], [USDC]).size).toBe(1);
  });
});

describe("validatePools", () => {
  const prices = derivePrices([usdcWeth, thinUsdcWeth], [USDC]);
  const base = {
    states: [usdcWeth, thinUsdcWeth],
    allowedTokens: new Set([USDC.toLowerCase(), WETH.toLowerCase()]),
    prices,
    minLiquidityUsd: 50_000n * E18,
  };

  it("accepts an authentic, allowlisted, deep pool", () => {
    const [v] = validatePools({
      ...base,
      pools: [usdcWeth.pool],
      authentic: new Set([usdcWeth.pool.address.toLowerCase()]),
    });
    expect(v).toMatchObject({ ok: true, reasons: [] });
    expect(v!.liquidityUsd).toBe(60_000_000n * E18);
  });

  it("rejects fake, non-allowlisted, shallow and stateless pools with every reason", () => {
    const stranger: PoolMeta = {
      ...usdcWeth.pool,
      address: "0x0000000000000000000000000000000000000009",
      token1: WBTC,
    };
    const verdicts = validatePools({ ...base, pools: [thinUsdcWeth.pool, stranger], authentic: new Set() });
    expect(verdicts[0]!.reasons).toEqual(["NOT_FROM_FACTORY", "LOW_LIQUIDITY"]);
    expect(verdicts[1]!.reasons).toEqual(["NOT_FROM_FACTORY", "TOKEN_NOT_ALLOWED", "NO_STATE"]);
  });
});

describe("V3 helpers", () => {
  it("compresses ticks toward −∞ like the pool contract", () => {
    expect(compressTick(-1, 60)).toBe(-1);
    expect(compressTick(-60, 60)).toBe(-1);
    expect(compressTick(-61, 60)).toBe(-2);
    expect(compressTick(59, 60)).toBe(0);
    expect(compressTick(-887272, 1) >> 8).toBe(-3466);
  });

  it("converts pips to conservative bps", () => {
    expect([100, 500, 3000, 10000, 1].map(pipsToBps)).toEqual([1, 5, 30, 100, 1]);
  });
});

describe("factory", () => {
  // Adapters do no I/O at construction; any viem PublicClient-shaped value works here.
  const client = createPublicClient({ transport: http("http://127.0.0.1:1") });
  it("builds one adapter per registry DEX on verified networks", () => {
    for (const id of [1, 42161, 8453]) {
      const net = getNetwork(id);
      const reg = createAdaptersForNetwork(net, client);
      expect(reg.list(id).map((a) => a.key)).toEqual(net.dexes.map((d) => d.key).toSorted());
      expect(factoryRefs(net)).toHaveLength(net.dexes.length);
      expect(stableTokens(net).length).toBeGreaterThan(0);
    }
  });

  it("encodes the executor's per-hop calldata with the registry adapterId, and gas per hop", () => {
    const reg = createAdaptersForNetwork(getNetwork(1), client);
    const a2 = reg.get(1, "uniswap-v2");
    const s2 = reg.get(1, "sushiswap-v2");
    const a3 = reg.get(1, "uniswap-v3");
    expect(a2).toBeInstanceOf(UniswapV2Adapter);
    expect(a3).toBeInstanceOf(UniswapV3Adapter);
    const hop = {
      pool: { ...usdcWeth.pool, feePips: 500 },
      tokenIn: USDC,
      tokenOut: WETH,
      amountIn: 1n,
      minAmountOut: 7n,
    };
    // UniswapV3Adapter.swap decodes abi.encode(uint24 fee); UniswapV2Adapter.swap decodes abi.encode(address pair).
    expect(a3.encodeSwap(hop)).toEqual({ adapterId: 3, data: encodeAbiParameters([{ type: "uint24" }], [500]) });
    expect(a2.encodeSwap(hop)).toEqual({
      adapterId: 1,
      data: encodeAbiParameters([{ type: "address" }], [hop.pool.address]),
    });
    expect(s2.encodeSwap(hop).adapterId).toBe(2);
    expect(decodeAbiParameters([{ type: "address" }], a2.encodeSwap(hop).data)[0]).toBe(hop.pool.address);
    expect(a2.estimateHopGas(hop.pool)).toBe(HOP_GAS.UNISWAP_V2);
    expect(a3.estimateHopGas(hop.pool, 2)).toBe(HOP_GAS.UNISWAP_V3_BASE + 2n * HOP_GAS.UNISWAP_V3_PER_TICK);
    const bare = new UniswapV2Adapter({
      chainId: 1,
      key: "x",
      multicall3: WETH,
      client,
      factory: WETH,
      router: WETH,
      feeBps: 30,
    });
    expect(() => bare.encodeSwap(hop)).toThrow(/no adapterId/);
  });
});

/** Scripted SafetyClient: answers decimals/balanceOf/probe like a token would. */
function fakeChain(o: {
  decimals?: number;
  balance: bigint;
  feeBps?: bigint;
  transferReverts?: boolean;
  code?: Hex;
  impl?: Address;
}) {
  const decSel = toFunctionSelector("function decimals()");
  const balSel = toFunctionSelector("function balanceOf(address)");
  const probeSel = toFunctionSelector("function probe(address,address,uint256)");
  const seenOverrides: Hex[] = [];
  const client: SafetyClient = {
    call: async ({ data, stateOverride }) => {
      if (data.startsWith(decSel)) {
        if (o.decimals === undefined) return { data: "0x" };
        return { data: encodeFunctionResult({ abi: ERC20_ABI, functionName: "decimals", result: o.decimals }) };
      }
      if (data.startsWith(balSel))
        return { data: encodeFunctionResult({ abi: ERC20_ABI, functionName: "balanceOf", result: o.balance }) };
      if (data.startsWith(probeSel)) {
        seenOverrides.push(...(stateOverride ?? []).map((s) => s.code));
        if (o.transferReverts) throw new Error("execution reverted: TRANSFER_FAILED");
        const [, , amount] = decodeAbiParameters(
          [{ type: "address" }, { type: "address" }, { type: "uint256" }],
          `0x${data.slice(10)}`,
        );
        const received = amount - (amount * (o.feeBps ?? 0n)) / 10_000n;
        return {
          data: encodeFunctionResult({ abi: TRANSFER_PROBE_ABI, functionName: "probe", result: [received, amount] }),
        };
      }
      throw new Error(`unexpected call ${data.slice(0, 10)}`);
    },
    getCode: async ({ address }) =>
      o.impl && address === o.impl ? (o.code ?? "0x") : o.impl ? "0x" : (o.code ?? "0x6000"),
    getStorageAt: async ({ slot }) =>
      slot === EIP1967_IMPLEMENTATION_SLOT && o.impl
        ? encodeAbiParameters([{ type: "address" }], [o.impl])
        : "0x0000000000000000000000000000000000000000000000000000000000000000",
  };
  return { client, seenOverrides };
}

const token: Address = "0x1111111111111111111111111111111111111111";
const holder: Address = "0x2222222222222222222222222222222222222222";
const svc = (o: Parameters<typeof fakeChain>[0]) =>
  new TokenSafetyService(fakeChain(o).client).check(token, holder, 5n);

describe("TokenSafetyService", () => {
  it("passes a plain token and injects the probe code at the holder", async () => {
    const { client, seenOverrides } = fakeChain({ decimals: 18, balance: 10n ** 21n });
    const f = await new TokenSafetyService(client).check(token, holder, 5n);
    expect(f).toMatchObject({ safe: true, transferOk: true, feeOnTransfer: false, transferFeeBps: 0, reasons: [] });
    expect(seenOverrides).toEqual([TRANSFER_PROBE_RUNTIME]);
  });

  it("flags fee-on-transfer with the measured fee", async () => {
    const { client } = fakeChain({ decimals: 9, balance: 10n ** 21n, feeBps: 500n });
    const f = await new TokenSafetyService(client).check(token, holder, 5n);
    expect(f).toMatchObject({ safe: false, feeOnTransfer: true, transferFeeBps: 500 });
    expect(f.reasons).toContain("FEE_ON_TRANSFER");
  });

  it("fails closed on reverting transfers, bad decimals and empty holders", async () => {
    expect((await svc({ decimals: 18, balance: 10n ** 18n, transferReverts: true })).reasons).toContain(
      "TRANSFER_FAILED",
    );
    expect((await svc({ decimals: 77, balance: 10n ** 18n })).reasons).toContain("DECIMALS_OUT_OF_RANGE");
    expect((await svc({ balance: 10n ** 18n })).reasons).toContain("DECIMALS_UNREADABLE");
    const empty = await svc({ decimals: 18, balance: 0n });
    expect(empty).toMatchObject({ safe: false, transferOk: null, reasons: ["NO_HOLDER_BALANCE"] });
  });

  it("reports blacklist functions and proxies as information, not rejection", async () => {
    const impl: Address = "0x3333333333333333333333333333333333333333";
    const code: Hex = `0x6080604063${BLACKLIST_SELECTORS[0]!.slice(2)}14`;
    const f = await new TokenSafetyService(fakeChain({ decimals: 6, balance: 10n ** 12n, impl, code }).client).check(
      token,
      holder,
      5n,
    );
    expect(f).toMatchObject({ safe: true, blacklistable: true, upgradeableProxy: true, implementation: impl });
    expect(codeHasSelector("0x6312345678", "0x12345678")).toBe(true);
    expect(codeHasSelector("0x12345678", "0x12345678")).toBe(false); // not behind PUSH4
  });
});

describe("TransferProbe bytecode", () => {
  const artifact = join(import.meta.dirname, "../../../contracts/out/TransferProbe.sol/TransferProbe.json");
  it.skipIf(!existsSync(artifact))("matches a fresh forge build (else run probe:sync)", () => {
    const json: unknown = JSON.parse(readFileSync(artifact, "utf8"));
    expect(json).toMatchObject({ deployedBytecode: { object: TRANSFER_PROBE_RUNTIME } });
  });

  it("encodes probe calls the contract understands", () => {
    const data = encodeFunctionData({ abi: TRANSFER_PROBE_ABI, functionName: "probe", args: [WETH, USDC, 1n] });
    expect(TRANSFER_PROBE_RUNTIME.includes(data.slice(2, 10))).toBe(true);
  });
});

describe("pool state wire format", () => {
  it("round-trips V2 and V3 states exactly", async () => {
    const { serializePoolState, deserializePoolState, poolStateKey } = await import("./serialize");
    expect(deserializePoolState(serializePoolState(usdcWeth))).toEqual(usdcWeth);
    const v3: PoolState = {
      kind: "V3",
      pool: { ...usdcWeth.pool, type: "UNISWAP_V3", dexKey: "uniswap-v3", feeBps: 5, feePips: 500, tickSpacing: 10 },
      blockNumber: 9n,
      v3: {
        sqrtPriceX96: 2n ** 96n,
        tick: -5,
        liquidity: 2n ** 127n,
        feePips: 500,
        tickSpacing: 10,
        wordRange: { min: -2, max: 2 },
        tickBitmap: new Map([[-1, (1n << 255n) | 1n]]),
        liquidityNet: new Map([[-2560, -(2n ** 100n)]]),
      },
    };
    expect(deserializePoolState(serializePoolState(v3))).toEqual(v3);
    expect(() => deserializePoolState('{"v":0}')).toThrow(/pool state/);
    expect(poolStateKey(1, usdcWeth.pool.address)).toBe(`pool:state:1:${usdcWeth.pool.address.toLowerCase()}`);
  });
});
