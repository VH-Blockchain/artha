import { estimateL1DataFee, getFeeQuote } from "@arb/chain";
import { expireStaleOpportunities, listActivePools, tokenSafetyIndex, upsertActiveOpportunity, type Db } from "@arb/db";
import { deserializePoolState, type PoolState, poolStateKey, stableTokens } from "@arb/dex-adapters";
import {
  encodeExecuteArb,
  type EngineConfig,
  type FlashProvider,
  type GasContext,
  readFlashProviders,
} from "@arb/engine";
import type { Redis } from "ioredis";
import type { ChainContext } from "./chains";
import { toPoolMeta } from "./chains";

import type { EngineIO } from "./jobs/engine-run";

/** Redis pub/sub channel for engine output (D4: the API relays it to dashboards). */
export const oppsChannel = (chainId: number) => `opps:${chainId}`;

const MGET_CHUNK = 500;

/** Simple time-boxed cache for values that change slowly (pools, tokens, flash fees). */
function cached<T>(ttlMs: number, load: () => Promise<T>): () => Promise<T> {
  let v: { at: number; value: T } | null = null;
  return async () => {
    if (v && Date.now() - v.at < ttlMs) return v.value;
    v = { at: Date.now(), value: await load() };
    return v.value;
  };
}

/**
 * Representative executeArb calldata (3 hops) for the L1 data fee estimate on L2s. The fee depends
 * on calldata size, so a typical route gives the right magnitude without the exact route.
 */
function sampleCalldata(ctx: ChainContext) {
  const t = ctx.net.wrappedNative!;
  const hop = {
    adapterId: 1,
    tokenIn: t,
    tokenOut: t,
    minAmountOut: 10n ** 18n,
    data: `0x${"ab".repeat(160)}` as const,
  };
  return encodeExecuteArb({
    startToken: t,
    hops: [hop, hop, hop],
    amountIn: 10n ** 18n,
    minProfit: 10n ** 15n,
    deadline: 2n ** 40n,
    mode: "FLASH_BALANCER",
  });
}

export function engineIO(ctx: ChainContext, db: Db, redis: Redis, config: EngineConfig): EngineIO {
  const { net, rpc } = ctx;
  const chainId = net.chainId;
  if (!net.wrappedNative) throw new Error(`network ${chainId} has no wrappedNative`);
  const client = rpc.client();
  const calldata = sampleCalldata(ctx);
  return {
    chainId,
    blockTimeMs: net.blockTimeMs,
    wrappedNative: net.wrappedNative,
    stables: stableTokens(net),
    adapters: ctx.registry,
    config,
    loadPools: cached(30_000, async () =>
      (await listActivePools(db, chainId)).map((r) => ({
        id: r.id,
        dexId: r.dex.id,
        token0Id: r.token0.id,
        token1Id: r.token1.id,
        meta: toPoolMeta(chainId, r),
      })),
    ),
    loadTokens: cached(30_000, async () => {
      const idx = await tokenSafetyIndex(db, chainId);
      return new Map(
        [...idx].map(([a, t]) => [
          a,
          { id: t.id, decimals: t.decimals, allowlisted: t.isAllowlisted, riskFlags: t.riskFlags },
        ]),
      );
    }),
    readStates: async (pools) => {
      const out: PoolState[] = [];
      for (let i = 0; i < pools.length; i += MGET_CHUNK) {
        const keys = pools.slice(i, i + MGET_CHUNK).map((p) => poolStateKey(chainId, p.address));
        // oxlint-disable-next-line no-await-in-loop -- bounded chunks of MGET
        const vals = await redis.mget(...keys);
        for (const v of vals) {
          if (!v) continue;
          try {
            out.push(deserializePoolState(v));
          } catch {
            // Wrong format version: price-monitor rewrites it on its next full refresh.
          }
        }
      }
      return out;
    },
    gas: cached(Math.max(net.blockTimeMs, 1_000), async (): Promise<GasContext> => {
      const q = await getFeeQuote(client);
      const l1DataFeeWei =
        net.gas.l1DataFee === "none"
          ? 0n
          : await estimateL1DataFee(client, {
              model: net.gas.l1DataFee,
              ...(net.gas.l1FeeOracle ? { oracle: net.gas.l1FeeOracle } : {}),
              chainId,
              to: net.wrappedNative!,
              data: calldata,
            });
      return { baseFeePerGas: q.baseFeePerGas, priorityFeePerGas: q.maxPriorityFeePerGas, l1DataFeeWei };
    }),
    flashProviders: cached<FlashProvider[]>(3_600_000, () => readFlashProviders(net, client)),
    persist: (o) => upsertActiveOpportunity(db, o),
    expire: (minValid) => expireStaleOpportunities(db, chainId, minValid),
    publish: async (msg) => {
      await redis.publish(oppsChannel(chainId), JSON.stringify(msg));
    },
    now: () => new Date(),
  };
}
