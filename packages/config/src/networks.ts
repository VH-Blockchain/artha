import { isAddress } from "viem";
import { z } from "zod";
import { DexType } from "@arb/shared";
import arbitrum from "../networks/42161.json" with { type: "json" };
import base from "../networks/8453.json" with { type: "json" };
import bsc from "../networks/56.json" with { type: "json" };
import ethereum from "../networks/1.json" with { type: "json" };
import local from "../networks/31337.json" with { type: "json" };
import localDex from "../networks/31338.json" with { type: "json" };
import optimism from "../networks/10.json" with { type: "json" };
import polygon from "../networks/137.json" with { type: "json" };
import robinhood from "../networks/4663.json" with { type: "json" };
import sepolia from "../networks/11155111.json" with { type: "json" };

/** Checksummed address only: a typo'd lowercase address can't slip through. */
const address = z.string().refine((a) => isAddress(a, { strict: true }), "must be an EIP-55 checksummed address");

/** Official docs / official repo / official SDK URL the address was read from (never guessed). */
const source = z.url();

const dexSchema = z.object({
  key: z.string().regex(/^[a-z0-9-]+$/),
  type: z.enum(DexType),
  factory: address,
  /** UniswapV2Router02-compatible router (V2) or SwapRouter02 (V3). */
  router: address.optional(),
  /** QuoterV2 (V3 only). */
  quoter: address.optional(),
  /** Constant-product swap fee (V2). V3 fees come from the pool's fee tier. */
  feeBps: z.number().int().min(0).max(10_000).optional(),
  /** V3 fee tiers in hundredths of a bip (500 = 0.05%), each checked on-chain by `pnpm registry:verify`. */
  feeTiers: z.array(z.number().int().positive()).optional(),
  /**
   * CREATE2 init-code hash of the factory's pools (V2 pair / V3 pool). The on-chain adapters use it to
   * reject look-alike pools. `pnpm registry:verify` recomputes a real pool's address with it and compares
   * against factory.getPair / getPool.
   */
  initCodeHash: z
    .string()
    .regex(/^0x[0-9a-f]{64}$/)
    .optional(),
  /**
   * ArbExecutor adapter slot (uint8, unique per network). One adapter contract per DEX (each has its own
   * factory + init-code hash), so the id is per DEX, not per DEX type.
   */
  adapterId: z.number().int().min(1).max(255).optional(),
  source,
});

/** Flash-loan fees are read on-chain at quote time, never stored here (they change by governance). */
const flashLoanSchema = z.discriminatedUnion("key", [
  z.object({ key: z.literal("balancer-v2"), contract: address, source }),
  z.object({ key: z.literal("aave-v3"), contract: address, addressesProvider: address, source }),
]);

const tokenSchema = z.object({
  symbol: z.string().min(1),
  address,
  decimals: z.number().int().min(0).max(36),
  allowlisted: z.boolean(),
  source,
});

export const networkSchema = z
  .object({
    chainId: z.number().int().positive(),
    key: z.string().regex(/^[a-z0-9-]+$/),
    name: z.string(),
    nativeToken: z.object({ symbol: z.string(), decimals: z.literal(18) }),
    /** Canonical wrapped native token (WETH9-style). null until verified. */
    wrappedNative: address.nullable(),
    blockTimeMs: z.number().int().positive(),
    gas: z.object({
      type: z.enum(["eip1559", "legacy"]),
      /**
       * How the L1 data cost is charged (P3.6 gas estimator):
       * none = L1 itself; op-stack = separate L1 fee (GasPriceOracle predeploy);
       * arbitrum = folded into gasUsed (NodeInterface.gasEstimateL1Component).
       */
      l1DataFee: z.enum(["none", "op-stack", "arbitrum"]),
      /** GasPriceOracle predeploy (op-stack) or NodeInterface (arbitrum, eth_call only). */
      l1FeeOracle: address.optional(),
      /** Official docs URL for l1FeeOracle. */
      l1FeeOracleSource: source.optional(),
    }),
    /** Multicall3 (P2.3). Required on verified networks; proven on-chain by registry:verify. */
    multicall3: address.optional(),
    isTestnet: z.boolean(),
    isLocal: z.boolean(),
    explorerUrl: z.url().nullable(),
    /**
     * Our own contracts on this network (P4.14), written by contracts/scripts/deploy with WRITE_REGISTRY=true.
     * `{}` until a real deployment (never written for local forks).
     */
    deployments: z
      .object({
        executorFactory: address,
        implementation: address,
        adapters: z.record(z.string(), address),
        flashModules: z.record(z.string(), address),
        deployedAtBlock: z.number().int().nonnegative(),
      })
      .partial()
      .strict(),
    /** false until DEX / flash-loan / token addresses are verified from official sources (P1.4). */
    verified: z.boolean(),
    dexes: z.array(dexSchema),
    flashLoanProviders: z.array(flashLoanSchema),
    tokens: z.array(tokenSchema),
  })
  .superRefine((n, ctx) => {
    if (!n.verified && n.dexes.length + n.flashLoanProviders.length + n.tokens.length > 0) {
      ctx.addIssue({ code: "custom", message: `chain ${n.chainId}: protocol entries require "verified": true` });
    }
    if (n.verified && !n.wrappedNative) {
      ctx.addIssue({ code: "custom", path: ["wrappedNative"], message: "required on a verified network" });
    }
    if (n.verified && !n.multicall3) {
      ctx.addIssue({ code: "custom", path: ["multicall3"], message: "required on a verified network" });
    }
    if (n.verified && n.gas.l1DataFee !== "none" && !(n.gas.l1FeeOracle && n.gas.l1FeeOracleSource)) {
      ctx.addIssue({ code: "custom", path: ["gas", "l1FeeOracle"], message: "L2 needs l1FeeOracle and its source" });
    }
    const keys = [...n.dexes.map((d) => d.key), ...n.flashLoanProviders.map((f) => f.key)];
    for (const k of new Set(keys)) {
      if (keys.indexOf(k) !== keys.lastIndexOf(k)) ctx.addIssue({ code: "custom", message: `duplicate key ${k}` });
    }
    const ids = n.dexes.flatMap((d) => (d.adapterId === undefined ? [] : [d.adapterId]));
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: "duplicate dex adapterId" });
    const symbols = n.tokens.map((t) => t.symbol);
    const tokenAddrs = n.tokens.map((t) => t.address);
    for (const [i, s] of symbols.entries()) {
      if (symbols.indexOf(s) !== i) ctx.addIssue({ code: "custom", message: `duplicate token symbol ${s}` });
      if (tokenAddrs.indexOf(tokenAddrs[i]!) !== i) {
        ctx.addIssue({ code: "custom", message: `duplicate token address ${tokenAddrs[i]}` });
      }
    }
    if (n.wrappedNative && n.tokens.length && !tokenAddrs.includes(n.wrappedNative)) {
      ctx.addIssue({ code: "custom", path: ["tokens"], message: "wrappedNative must be listed in tokens" });
    }
    for (const d of n.dexes) {
      if (d.type === "UNISWAP_V2" && (d.feeBps === undefined || !d.router)) {
        ctx.addIssue({ code: "custom", message: `${d.key}: UNISWAP_V2 needs router and feeBps` });
      }
      if ((d.type === "UNISWAP_V2" || d.type === "UNISWAP_V3") && (!d.initCodeHash || d.adapterId === undefined)) {
        ctx.addIssue({ code: "custom", message: `${d.key}: ${d.type} needs initCodeHash and adapterId` });
      }
      if (d.type === "UNISWAP_V3" && (!d.feeTiers?.length || !d.quoter)) {
        ctx.addIssue({ code: "custom", message: `${d.key}: UNISWAP_V3 needs quoter and feeTiers` });
      }
    }
  });

export type NetworkConfig = z.infer<typeof networkSchema>;

const RAW: unknown[] = [ethereum, optimism, bsc, polygon, base, arbitrum, robinhood, sepolia, local, localDex];

function build(): ReadonlyMap<number, NetworkConfig> {
  const map = new Map<number, NetworkConfig>();
  for (const raw of RAW) {
    const net = networkSchema.parse(raw);
    if (map.has(net.chainId)) throw new Error(`duplicate chainId ${net.chainId}`);
    map.set(net.chainId, net);
  }
  return map;
}

export const networks: ReadonlyMap<number, NetworkConfig> = build();

export function getNetwork(chainId: number): NetworkConfig {
  const n = networks.get(chainId);
  if (!n) throw new Error(`Unknown chainId ${chainId}`);
  return n;
}
