/**
 * Fork test (P2.9/P2.10 DoD): for real pools at one pinned block, the pure local quote must equal the
 * deployed router (V2 getAmountsOut) / QuoterV2 (V3) answer to the wei.
 *
 *   FORK_RPC_URL=<archive or recent-state RPC> [FORK_BLOCK_NUMBER=<n>] [FORK_CHAIN_ID=1] pnpm --filter @arb/dex-adapters test:fork
 *
 * Without FORK_BLOCK_NUMBER it pins head-2, which any full node (and public RPCs) can serve; a pinned
 * old block needs an archive node and makes the run fully deterministic.
 */
import { createPublicClient, http, type Address, type PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import { getNetwork } from "@arb/config";
import { InsufficientTickData } from "@arb/amm-math";
import {
  allowlistedTokens,
  checkFactoryAuthenticity,
  createAdaptersForNetwork,
  derivePrices,
  factoryRefs,
  stableTokens,
  TokenSafetyService,
  validatePools,
  type PoolState,
} from "../../src";

const url = process.env["FORK_RPC_URL"];
const chainId = Number(process.env["FORK_CHAIN_ID"] ?? "1"); // float-ok: chain id
const TARGET = 20;

/** A pool holding `token`: the probe transfers from its balance. */
function holderOf(states: readonly PoolState[], token: Address): Address {
  return states.filter((s) => s.pool.token0 === token || s.pool.token1 === token).map((s) => s.pool.address)[0]!;
}

describe.skipIf(!url)(`fork: local quote == on-chain quote (chain ${chainId})`, () => {
  const net = getNetwork(chainId);
  const client = createPublicClient({ transport: http(url, { batch: true, retryCount: 3 }) }) as PublicClient;
  const registry = createAdaptersForNetwork(net, client);
  let block: bigint;
  let states: PoolState[] = [];

  it("discovers and fetches pools on every registry DEX at one block", async () => {
    const pinned = process.env["FORK_BLOCK_NUMBER"];
    block = pinned ? BigInt(pinned) : (await client.getBlockNumber()) - 2n;
    const tokens = allowlistedTokens(net);
    for (const a of registry.list(chainId)) {
      // oxlint-disable-next-line no-await-in-loop -- one DEX at a time keeps public RPCs happy
      const pools = await a.discoverPools({ tokens });
      expect(pools.length, a.key).toBeGreaterThan(0);
      // oxlint-disable-next-line no-await-in-loop -- see above
      const fetched = await a.fetchState(pools, block);
      expect(fetched.length, `${a.key} states`).toBe(pools.length);
      states.push(...fetched);
    }
    expect(new Set(states.map((s) => s.pool.dexKey)).size).toBe(registry.list(chainId).length);
  }, 120_000);

  it(`quotes min(${TARGET}, all) pools exactly like the deployed contracts`, async () => {
    const prices = derivePrices(states, stableTokens(net));
    // Deepest pools first: they are what the engine trades, and their quotes are meaningful.
    const ranked = states
      .map((s) => ({ s, usd: registry.forPool(s.pool).liquidityUsd(s, prices) }))
      .toSorted((a, b) => (b.usd > a.usd ? 1 : b.usd < a.usd ? -1 : 0));
    let compared = 0;
    let pools = 0;
    const mismatches: string[] = [];
    for (const { s, usd } of ranked) {
      if (pools >= TARGET || usd === 0n) break;
      const a = registry.forPool(s.pool);
      let poolCompared = false;
      for (const tokenIn of [s.pool.token0, s.pool.token1]) {
        const dec = tokenIn === s.pool.token0 ? s.pool.decimals0 : s.pool.decimals1;
        const p = prices.get(tokenIn.toLowerCase());
        if (!p) continue;
        // $100, $10k and $250k worth of tokenIn (bigint math: 1e18 USD fixed point).
        for (const usdIn of [100n, 10_000n, 250_000n]) {
          const amountIn = (usdIn * 10n ** 18n * 10n ** BigInt(dec)) / p;
          if (amountIn === 0n) continue;
          let local: bigint;
          try {
            local = a.quote(s, tokenIn, amountIn).amountOut;
          } catch (e) {
            if (e instanceof InsufficientTickData) continue; // honest refusal, not a mismatch
            throw e;
          }
          // oxlint-disable-next-line no-await-in-loop -- sequential eth_calls at the pinned block
          const onChain = await a.quoteOnChain!(s.pool, tokenIn, amountIn, block);
          compared++;
          poolCompared = true;
          if (local !== onChain)
            mismatches.push(`${s.pool.dexKey} ${s.pool.address} in=${amountIn}: local ${local} chain ${onChain}`);
        }
      }
      if (poolCompared) pools++;
    }
    expect(mismatches).toEqual([]);
    // Ethereum's registry (4 tokens, 3 DEXs) yields > 20 live pools; the L2 registries (WETH/USDC)
    // hold 6, all of which must be compared.
    const want = Math.min(TARGET, ranked.filter((r) => r.usd > 0n).length);
    expect(pools).toBeGreaterThanOrEqual(want);
    expect(compared).toBeGreaterThanOrEqual(want * 2);
  }, 300_000);

  it("validates pools: all discovered pools are factory-authentic and the deep ones pass", async () => {
    const pools = states.map((s) => s.pool);
    const authentic = await checkFactoryAuthenticity(client, net.multicall3!, pools, factoryRefs(net), block);
    expect(authentic.size).toBe(pools.length);
    const verdicts = validatePools({
      pools,
      states,
      authentic,
      allowedTokens: new Set(allowlistedTokens(net).map((t) => t.toLowerCase())),
      prices: derivePrices(states, stableTokens(net)),
      minLiquidityUsd: 50_000n * 10n ** 18n,
    });
    expect(verdicts.filter((v) => v.ok).length).toBeGreaterThan(0);
    // A fake pool (a token address posing as a pool) is rejected.
    const fake = { ...pools[0]!, address: net.tokens[0]!.address };
    const fakeAuth = await checkFactoryAuthenticity(client, net.multicall3!, [fake], factoryRefs(net), block);
    expect(fakeAuth.size).toBe(0);
  }, 120_000);

  it("token safety: allowlisted tokens transfer cleanly; USDC/USDT flagged blacklistable", async () => {
    const svc = new TokenSafetyService(client);
    for (const t of net.tokens) {
      // oxlint-disable-next-line no-await-in-loop -- few tokens, sequential reads
      const flags = await svc.check(t.address, holderOf(states, t.address), block);
      expect(flags.decimals, t.symbol).toBe(t.decimals);
      expect(flags.transferOk, t.symbol).toBe(true);
      expect(flags.feeOnTransfer, t.symbol).toBe(false);
      expect(flags.safe, `${t.symbol}: ${flags.reasons.join(",")}`).toBe(true);
      if (t.symbol === "USDC" || t.symbol === "USDT") expect(flags.blacklistable, t.symbol).toBe(true);
      if (t.symbol === "USDC") expect(flags.upgradeableProxy).toBe(true);
    }
  }, 120_000);
});
