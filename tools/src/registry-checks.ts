// Checks run one at a time on purpose: public RPCs rate-limit bursts, and ordered output is easier to read.
/* oxlint-disable no-await-in-loop */
import {
  type Address,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getCreate2Address,
  type Hex,
  isAddress,
  isAddressEqual,
  isHex,
  keccak256,
  parseAbi,
} from "viem";
import { estimateL1DataFee, multicall } from "@arb/chain";
import type { NetworkConfig } from "@arb/config";

/**
 * On-chain cross-checks for the network registry (P1.4). Every address in
 * packages/config/networks/*.json was copied from an official source; these checks prove the
 * contracts at those addresses are what the source says they are, and that they reference each
 * other consistently (router → factory, router → WETH, Aave pool ↔ provider, token decimals).
 */

/** The subset of a viem PublicClient this module needs (lets tests pass a fake). */
export interface ChainReader {
  getChainId(): Promise<number>;
  getCode(args: { address: Address }): Promise<string | undefined>;
  call(args: { to: Address; data: Hex; blockNumber?: bigint }): Promise<{ data?: Hex | undefined }>;
  readContract(args: {
    address: Address;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
    blockNumber?: bigint;
  }): Promise<unknown>;
  /** Optional: enables the block-time check (price-monitor polls at blockTimeMs). */
  getBlock?(args?: { blockNumber?: bigint }): Promise<{ number: bigint | null; timestamp: bigint }>;
}

export interface CheckResult {
  ok: boolean;
  label: string;
  detail?: string;
}

const V2_ROUTER = parseAbi(["function factory() view returns (address)", "function WETH() view returns (address)"]);
const V2_FACTORY = parseAbi([
  "function allPairsLength() view returns (uint256)",
  "function getPair(address, address) view returns (address)",
]);
const V3_FACTORY = parseAbi([
  "function feeAmountTickSpacing(uint24) view returns (int24)",
  "function getPool(address, address, uint24) view returns (address)",
]);

const ZERO = "0x0000000000000000000000000000000000000000";

/** CREATE2 pool address as the on-chain adapters compute it (UniswapV2Library.pairFor / PoolAddress). */
export function create2PoolAddress(
  type: "UNISWAP_V2" | "UNISWAP_V3",
  factory: Address,
  initCodeHash: Hex,
  a: Address,
  b: Address,
  fee = 0,
): Address {
  const [t0, t1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  const salt =
    type === "UNISWAP_V2"
      ? keccak256(encodePacked(["address", "address"], [t0, t1]))
      : keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }], [t0, t1, fee]));
  return getCreate2Address({ from: factory, salt, bytecodeHash: initCodeHash });
}
const V3_PERIPHERY = parseAbi(["function factory() view returns (address)", "function WETH9() view returns (address)"]);
const BALANCER_VAULT = parseAbi(["function WETH() view returns (address)"]);
const AAVE_POOL = parseAbi([
  "function ADDRESSES_PROVIDER() view returns (address)",
  "function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)",
]);
const AAVE_PROVIDER = parseAbi(["function getPool() view returns (address)"]);
const MULTICALL3_SELF = parseAbi([
  "function getChainId() view returns (uint256)",
  "function getBlockNumber() view returns (uint256)",
]);
const ERC20 = parseAbi(["function decimals() view returns (uint8)", "function symbol() view returns (string)"]);

function errorText(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.split("\n")[0] ?? msg;
}

function sameAddress(label: string, actual: unknown, expected: Address | null): string | true {
  if (!expected) return `${label}: nothing configured to compare with`;
  return typeof actual === "string" && isAddress(actual, { strict: false }) && isAddressEqual(actual, expected)
    ? true
    : `${label} is ${String(actual)}, registry says ${expected}`;
}

export async function verifyNetwork(net: NetworkConfig, client: ChainReader): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const check = async (label: string, fn: () => Promise<string | true>): Promise<void> => {
    try {
      const r = await fn();
      results.push(r === true ? { ok: true, label } : { ok: false, label, detail: r });
    } catch (e) {
      results.push({ ok: false, label, detail: errorText(e) });
    }
  };
  const read = (address: Address, abi: readonly unknown[], functionName: string, args?: readonly unknown[]) =>
    client.readContract({ address, abi, functionName, ...(args ? { args } : {}) });
  const hasCode = (address: Address) => async (): Promise<string | true> => {
    const code = await client.getCode({ address });
    return code && code !== "0x" ? true : "no contract code at this address";
  };

  await check(`chainId is ${net.chainId}`, async () => {
    const id = await client.getChainId();
    return id === net.chainId ? true : `RPC answered chainId ${id}`;
  });
  // Stop early on a wrong RPC: every other result would be meaningless.
  if (!results[0]?.ok) return results;

  const weth = net.wrappedNative;
  // Sequential on purpose: public RPCs rate-limit bursts.
  for (const d of net.dexes) {
    await check(`${d.key} factory has code`, hasCode(d.factory));
    if (d.type === "UNISWAP_V2" && d.router) {
      const router = d.router;
      await check(`${d.key} router.factory() = factory`, async () =>
        sameAddress("router.factory()", await read(router, V2_ROUTER, "factory"), d.factory),
      );
      await check(`${d.key} router.WETH() = wrappedNative`, async () =>
        sameAddress("router.WETH()", await read(router, V2_ROUTER, "WETH"), weth),
      );
      await check(`${d.key} factory has pairs`, async () => {
        const n = await read(d.factory, V2_FACTORY, "allPairsLength");
        return typeof n === "bigint" && n > 0n ? true : `allPairsLength() = ${String(n)}`;
      });
    }
    const other = net.tokens.find((t) => weth && !isAddressEqual(t.address, weth));
    if (weth && other && d.initCodeHash && (d.type === "UNISWAP_V2" || d.type === "UNISWAP_V3")) {
      const hash = d.initCodeHash;
      if (!isHex(hash)) throw new Error(`${d.key}: initCodeHash is not hex`);
      const type = d.type;
      await check(`${d.key} initCodeHash: CREATE2(${other.symbol}/WETH) = factory's pool`, async () => {
        for (const fee of type === "UNISWAP_V2" ? [0] : (d.feeTiers ?? [])) {
          const onChain =
            type === "UNISWAP_V2"
              ? await read(d.factory, V2_FACTORY, "getPair", [weth, other.address])
              : await read(d.factory, V3_FACTORY, "getPool", [weth, other.address, fee]);
          if (typeof onChain !== "string" || !isAddress(onChain) || onChain === ZERO) continue;
          const computed = create2PoolAddress(type, d.factory, hash, weth, other.address, fee);
          return isAddressEqual(computed, onChain) ? true : `computed ${computed}, factory says ${onChain}`;
        }
        return `no ${other.symbol}/WETH pool to compare against`;
      });
    }
    if (d.type === "UNISWAP_V3") {
      for (const fee of d.feeTiers ?? []) {
        await check(`${d.key} fee tier ${fee} enabled`, async () => {
          const spacing = await read(d.factory, V3_FACTORY, "feeAmountTickSpacing", [fee]);
          return typeof spacing === "number" && spacing > 0
            ? true
            : `feeAmountTickSpacing(${fee}) = ${String(spacing)}`;
        });
      }
      for (const [name, addr] of [
        ["router", d.router],
        ["quoter", d.quoter],
      ] as const) {
        if (!addr) continue;
        await check(`${d.key} ${name}.factory() = factory`, async () =>
          sameAddress(`${name}.factory()`, await read(addr, V3_PERIPHERY, "factory"), d.factory),
        );
        await check(`${d.key} ${name}.WETH9() = wrappedNative`, async () =>
          sameAddress(`${name}.WETH9()`, await read(addr, V3_PERIPHERY, "WETH9"), weth),
        );
      }
    }
  }

  for (const f of net.flashLoanProviders) {
    if (f.key === "balancer-v2") {
      await check(`balancer-v2 vault.WETH() = wrappedNative`, async () =>
        sameAddress("vault.WETH()", await read(f.contract, BALANCER_VAULT, "WETH"), weth),
      );
    } else {
      await check(`aave-v3 pool.ADDRESSES_PROVIDER() = addressesProvider`, async () =>
        sameAddress(
          "pool.ADDRESSES_PROVIDER()",
          await read(f.contract, AAVE_POOL, "ADDRESSES_PROVIDER"),
          f.addressesProvider,
        ),
      );
      await check(`aave-v3 provider.getPool() = pool`, async () =>
        sameAddress("provider.getPool()", await read(f.addressesProvider, AAVE_PROVIDER, "getPool"), f.contract),
      );
      await check(`aave-v3 flash-loan premium readable`, async () => {
        const p = await read(f.contract, AAVE_POOL, "FLASHLOAN_PREMIUM_TOTAL");
        return typeof p === "bigint" ? true : `unexpected FLASHLOAN_PREMIUM_TOTAL() = ${String(p)}`;
      });
    }
  }

  for (const t of net.tokens) {
    await check(`${t.symbol} decimals() = ${t.decimals}`, async () => {
      const dec = await read(t.address, ERC20, "decimals");
      return dec === t.decimals ? true : `decimals() = ${String(dec)}`;
    });
    await check(`${t.symbol} symbol() = ${t.symbol}`, async () => {
      const sym = await read(t.address, ERC20, "symbol");
      return sym === t.symbol ? true : `symbol() = ${String(sym)}`;
    });
  }

  if (net.multicall3) {
    const mc = net.multicall3;
    await check("multicall3 aggregate3 answers for this chain", async () => {
      const [id, block] = await multicall(
        client,
        [
          { target: mc, abi: MULTICALL3_SELF, functionName: "getChainId" },
          { target: mc, abi: MULTICALL3_SELF, functionName: "getBlockNumber" },
        ],
        { multicall3: mc },
      );
      if (!id?.ok || !block?.ok)
        return `aggregate3 failed: ${id?.ok ? "" : id?.error} ${block?.ok ? "" : block?.error}`;
      return id.result === BigInt(net.chainId) && typeof block.result === "bigint" && block.result > 0n
        ? true
        : `getChainId() = ${String(id.result)}`;
    });
  }

  if (client.getBlock) {
    const getBlock = client.getBlock.bind(client);
    await check(`blockTimeMs ${net.blockTimeMs} matches the chain (±2×, last 1000 blocks)`, async () => {
      const head = await getBlock();
      if (head.number === null || head.number < 1000n) return "chain too short to measure";
      const old = await getBlock({ blockNumber: head.number - 1000n });
      const avg = ((head.timestamp - old.timestamp) * 1000n) / 1000n; // ms per block over 1000 blocks
      const want = BigInt(net.blockTimeMs);
      return avg * 2n >= want && avg <= want * 2n ? true : `measured ${avg} ms per block`;
    });
  }

  if (net.gas.l1DataFee !== "none" && weth) {
    const oracle = net.gas.l1FeeOracle;
    await check(`L1 data fee oracle (${net.gas.l1DataFee}) quotes a sample tx`, async () => {
      const data = encodeFunctionData({
        abi: parseAbi(["function transfer(address,uint256) returns (bool)"]),
        functionName: "transfer",
        args: [weth, 1n],
      });
      const fee = await estimateL1DataFee(client, {
        model: net.gas.l1DataFee,
        ...(oracle ? { oracle } : {}),
        chainId: net.chainId,
        to: weth,
        data,
      });
      // The oracle answering is what matters. A zero quote is legitimate on Arbitrum/Orbit when Ethereum blob
      // space is cheap (ArbOS L1 price estimate reaches 0), so only a negative/failed quote fails the check.
      return fee >= 0n ? true : `L1 fee estimate = ${fee}`;
    });
  }
  return results;
}
