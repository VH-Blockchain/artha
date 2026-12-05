import { type Address, getAddress } from "viem";
import type { PoolMeta, PoolState } from "./types";

/**
 * Redis wire format for `pool:state:{chainId}:{address}` (P2.14): JSON with bigints as decimal
 * strings and V3 maps as entry arrays. Version-tagged so a format change can't be misread.
 */
export const POOL_STATE_VERSION = 1;

export const poolStateKey = (chainId: number, address: string) => `pool:state:${chainId}:${address.toLowerCase()}`;
/** Pub/sub channel: `{ blockNumber, pools: string[] }` after each refresh. */
export const poolUpdatesChannel = (chainId: number) => `pool:updates:${chainId}`;

interface WireMeta extends Omit<PoolMeta, "address" | "token0" | "token1"> {
  address: string;
  token0: string;
  token1: string;
}

type Wire =
  | { v: number; kind: "V2"; pool: WireMeta; blockNumber: string; reserve0: string; reserve1: string }
  | {
      v: number;
      kind: "V3";
      pool: WireMeta;
      blockNumber: string;
      sqrtPriceX96: string;
      tick: number;
      liquidity: string;
      feePips: number;
      tickSpacing: number;
      wordRange: { min: number; max: number };
      tickBitmap: Array<[number, string]>;
      liquidityNet: Array<[number, string]>;
    };

export function serializePoolState(s: PoolState): string {
  const pool: WireMeta = { ...s.pool };
  const w: Wire =
    s.kind === "V2"
      ? {
          v: POOL_STATE_VERSION,
          kind: "V2",
          pool,
          blockNumber: s.blockNumber.toString(),
          reserve0: s.reserve0.toString(),
          reserve1: s.reserve1.toString(),
        }
      : {
          v: POOL_STATE_VERSION,
          kind: "V3",
          pool,
          blockNumber: s.blockNumber.toString(),
          sqrtPriceX96: s.v3.sqrtPriceX96.toString(),
          tick: s.v3.tick,
          liquidity: s.v3.liquidity.toString(),
          feePips: s.v3.feePips,
          tickSpacing: s.v3.tickSpacing,
          wordRange: s.v3.wordRange,
          tickBitmap: [...s.v3.tickBitmap].map(([k, v]) => [k, v.toString()]),
          liquidityNet: [...s.v3.liquidityNet].map(([k, v]) => [k, v.toString()]),
        };
  return JSON.stringify(w);
}

export class PoolStateFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PoolStateFormatError";
  }
}

/** Parses what serializePoolState wrote. Throws PoolStateFormatError on any other input. */
export function deserializePoolState(json: string): PoolState {
  const w: unknown = JSON.parse(json);
  if (!isWire(w)) throw new PoolStateFormatError("not a pool state (wrong version or shape)");
  const pool: PoolMeta = {
    ...w.pool,
    address: addr(w.pool.address),
    token0: addr(w.pool.token0),
    token1: addr(w.pool.token1),
  };
  const blockNumber = BigInt(w.blockNumber);
  if (w.kind === "V2") {
    return { kind: "V2", pool, blockNumber, reserve0: BigInt(w.reserve0), reserve1: BigInt(w.reserve1) };
  }
  return {
    kind: "V3",
    pool,
    blockNumber,
    v3: {
      sqrtPriceX96: BigInt(w.sqrtPriceX96),
      tick: w.tick,
      liquidity: BigInt(w.liquidity),
      feePips: w.feePips,
      tickSpacing: w.tickSpacing,
      wordRange: w.wordRange,
      tickBitmap: new Map(w.tickBitmap.map(([k, v]) => [k, BigInt(v)])),
      liquidityNet: new Map(w.liquidityNet.map(([k, v]) => [k, BigInt(v)])),
    },
  };
}

function addr(a: string): Address {
  return getAddress(a);
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function isWire(v: unknown): v is Wire {
  if (!isObj(v) || v["v"] !== POOL_STATE_VERSION || !isObj(v["pool"]) || typeof v["blockNumber"] !== "string")
    return false;
  const p = v["pool"];
  if (typeof p["address"] !== "string" || typeof p["token0"] !== "string" || typeof p["token1"] !== "string")
    return false;
  if (v["kind"] === "V2") return typeof v["reserve0"] === "string" && typeof v["reserve1"] === "string";
  return (
    v["kind"] === "V3" &&
    typeof v["sqrtPriceX96"] === "string" &&
    typeof v["liquidity"] === "string" &&
    Array.isArray(v["tickBitmap"]) &&
    Array.isArray(v["liquidityNet"]) &&
    isObj(v["wordRange"])
  );
}
