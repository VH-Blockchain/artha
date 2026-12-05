import { type Address, getAddress, isAddressEqual, type PublicClient } from "viem";
import { multicall } from "@arb/chain";
import { V2_FACTORY_ABI, V2_PAIR_ABI, V3_FACTORY_ABI, V3_POOL_ABI } from "./abis";
import { liquidityUsdOf } from "./quote";
import type { PoolMeta, PoolState, PriceMap } from "./types";

/**
 * Pool validation filter (P2.11). A pool is used only if all hold:
 *  1. Authentic: the registry factory maps (token0, token1[, fee]) to this exact address AND the
 *     pool reports that factory. (BUILD_PLAN suggests checking the CREATE2 address; asking the
 *     factory is equivalent, needs no per-fork init-code hash, and catches look-alike pools too.)
 *  2. Both tokens are allowlisted, or passed TokenSafetyService (P2.12).
 *  3. Liquidity ≥ minLiquidityUsd at the validated block.
 */
export type PoolRejection = "NOT_FROM_FACTORY" | "TOKEN_NOT_ALLOWED" | "LOW_LIQUIDITY" | "NO_STATE";

export interface PoolVerdict {
  pool: PoolMeta;
  ok: boolean;
  reasons: PoolRejection[];
  liquidityUsd: bigint;
}

export interface FactoryRef {
  dexKey: string;
  type: "UNISWAP_V2" | "UNISWAP_V3";
  factory: Address;
}

/** Checks 1 for many pools in two multicall rounds. Returns the set of authentic pool addresses (lowercase). */
export async function checkFactoryAuthenticity(
  client: PublicClient,
  multicall3: Address,
  pools: readonly PoolMeta[],
  factories: readonly FactoryRef[],
  blockNumber?: bigint,
): Promise<Set<string>> {
  const byKey = new Map(factories.map((f) => [f.dexKey, f]));
  const usable = pools.filter((p) => byKey.has(p.dexKey));
  const calls = usable.flatMap((p) => {
    const f = byKey.get(p.dexKey)!;
    const lookup =
      f.type === "UNISWAP_V2"
        ? { target: f.factory, abi: V2_FACTORY_ABI, functionName: "getPair", args: [p.token0, p.token1] }
        : {
            target: f.factory,
            abi: V3_FACTORY_ABI,
            functionName: "getPool",
            args: [p.token0, p.token1, p.feePips ?? 0],
          };
    const reported = {
      target: p.address,
      abi: f.type === "UNISWAP_V2" ? V2_PAIR_ABI : V3_POOL_ABI,
      functionName: "factory",
    };
    return [lookup, reported];
  });
  const res = await multicall(client, calls, { multicall3, ...(blockNumber === undefined ? {} : { blockNumber }) });
  const ok = new Set<string>();
  usable.forEach((p, i) => {
    const f = byKey.get(p.dexKey)!;
    const a = res[2 * i]!;
    const b = res[2 * i + 1]!;
    if (
      a.ok &&
      b.ok &&
      typeof a.result === "string" &&
      typeof b.result === "string" &&
      isAddressEqual(getAddress(a.result), p.address) &&
      isAddressEqual(getAddress(b.result), f.factory)
    ) {
      ok.add(p.address.toLowerCase());
    }
  });
  return ok;
}

/** Applies all three rules. Pure given the authenticity set, allowed tokens and states. */
export function validatePools(input: {
  pools: readonly PoolMeta[];
  states: readonly PoolState[];
  authentic: ReadonlySet<string>;
  allowedTokens: ReadonlySet<string>;
  prices: PriceMap;
  minLiquidityUsd: bigint;
}): PoolVerdict[] {
  const stateOf = new Map(input.states.map((s) => [s.pool.address.toLowerCase(), s]));
  return input.pools.map((pool) => {
    const reasons: PoolRejection[] = [];
    if (!input.authentic.has(pool.address.toLowerCase())) reasons.push("NOT_FROM_FACTORY");
    if (!input.allowedTokens.has(pool.token0.toLowerCase()) || !input.allowedTokens.has(pool.token1.toLowerCase())) {
      reasons.push("TOKEN_NOT_ALLOWED");
    }
    const state = stateOf.get(pool.address.toLowerCase());
    let liquidityUsd = 0n;
    if (!state) reasons.push("NO_STATE");
    else {
      liquidityUsd = liquidityUsdOf(state, input.prices);
      if (liquidityUsd < input.minLiquidityUsd) reasons.push("LOW_LIQUIDITY");
    }
    return { pool, ok: reasons.length === 0, reasons, liquidityUsd };
  });
}
