// Deployments are sent one by one so nonces and addresses stay deterministic.
/* oxlint-disable no-await-in-loop */
/**
 * Deploys the platform contracts for the connected chain from the network registry (P4.14):
 * one adapter per registry DEX (factory + CREATE2 init-code hash), one module per flash-loan provider,
 * the ArbExecutor implementation (locked) and the ExecutorFactory, then sets the factory defaults that every new
 * user executor copies (adapters by registry adapterId, allowlisted tokens, flash modules).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type NetworkConfig, networks } from "@arb/config";
import type { Address } from "viem";

/** Structural slice of hardhat-viem used here (keeps this module testable). */
export interface Deployer {
  deployContract(name: string, args?: readonly unknown[]): Promise<{ address: Address }>;
  setDefaults(factory: Address, cfg: DefaultsConfig): Promise<void>;
}

export interface DefaultsConfig {
  adapterIds: number[];
  adapters: Address[];
  tokens: Address[];
  balancerModule: Address;
  aaveModule: Address;
}

export interface Deployment {
  chainId: number;
  network: string;
  executorFactory: Address;
  implementation: Address;
  adapters: Record<string, Address>;
  flashModules: Record<string, Address>;
  defaults: DefaultsConfig;
  deployedAtBlock: number;
  guardian: Address;
  admin: Address;
}

const ZERO: Address = "0x0000000000000000000000000000000000000000";

export async function deployCore(
  d: Deployer,
  opts: {
    chainId: number;
    network: string;
    admin: Address;
    guardian: Address;
    blockNumber: bigint;
    log?: (m: string) => void;
  },
): Promise<Deployment> {
  const log = opts.log ?? (() => {});
  const net: NetworkConfig | undefined = networks.get(opts.chainId);
  const adapters: Record<string, Address> = {};
  const ids: number[] = [];
  const addrs: Address[] = [];
  for (const dex of net?.dexes ?? []) {
    if (dex.adapterId === undefined || !dex.initCodeHash) continue;
    const c =
      dex.type === "UNISWAP_V2"
        ? await d.deployContract("UniswapV2Adapter", [dex.factory, dex.initCodeHash, BigInt(dex.feeBps ?? 30)])
        : dex.type === "UNISWAP_V3"
          ? await d.deployContract("UniswapV3Adapter", [dex.factory, dex.initCodeHash])
          : null;
    if (!c) continue;
    adapters[dex.key] = c.address;
    ids.push(dex.adapterId);
    addrs.push(c.address);
    log(`adapter ${dex.key} (id ${dex.adapterId}) ${c.address}`);
  }
  const flashModules: Record<string, Address> = {};
  for (const p of net?.flashLoanProviders ?? []) {
    const name = p.key === "balancer-v2" ? "BalancerFlashLoan" : "AaveV3FlashLoan";
    flashModules[p.key] = (await d.deployContract(name, [p.contract])).address;
    log(`flash module ${p.key} ${flashModules[p.key]}`);
  }
  const implementation = (await d.deployContract("ArbExecutor")).address;
  const executorFactory = (await d.deployContract("ExecutorFactory", [opts.admin, implementation, opts.guardian]))
    .address;
  log(`implementation ${implementation}`);
  log(`executorFactory ${executorFactory}`);

  const defaults: DefaultsConfig = {
    adapterIds: ids,
    adapters: addrs,
    tokens: (net?.tokens ?? []).map((t) => t.address),
    balancerModule: flashModules["balancer-v2"] ?? ZERO,
    aaveModule: flashModules["aave-v3"] ?? ZERO,
  };
  await d.setDefaults(executorFactory, defaults);
  if (!net?.dexes.length) log(`chain ${opts.chainId} has no registry DEXes: deployed the core only (no adapters)`);
  return {
    chainId: opts.chainId,
    network: opts.network,
    executorFactory,
    implementation,
    adapters,
    flashModules,
    defaults,
    deployedAtBlock: Number(opts.blockNumber), // float-ok: block height, far below 2^53
    guardian: opts.guardian,
    admin: opts.admin,
  };
}

const LOCAL_NETWORKS = new Set(["localhost", "hardhat", "default", "anvil"]);

/**
 * Always writes contracts/deployments/<network>-<chainId>.json. Merges into the network registry only for real
 * networks and only when asked (WRITE_REGISTRY=true): a local fork of mainnet has chainId 1, and its throwaway
 * addresses must never land in networks/1.json.
 */
export function writeDeployment(dep: Deployment, opts: { writeRegistry: boolean }): string[] {
  const root = join(import.meta.dirname, "../..");
  const written: string[] = [];
  mkdirSync(join(root, "deployments"), { recursive: true });
  const file = join(root, "deployments", `${dep.network}-${dep.chainId}.json`);
  writeFileSync(file, `${JSON.stringify(dep, null, 2)}\n`);
  written.push(file);
  if (opts.writeRegistry) {
    if (LOCAL_NETWORKS.has(dep.network))
      throw new Error(`refusing to write a ${dep.network} deployment into the registry`);
    const reg = join(root, "../packages/config/networks", `${dep.chainId}.json`);
    const json: unknown = JSON.parse(readFileSync(reg, "utf8"));
    if (typeof json !== "object" || json === null || Array.isArray(json))
      throw new Error(`${reg} is not a JSON object`);
    Object.assign(json, {
      deployments: {
        executorFactory: dep.executorFactory,
        implementation: dep.implementation,
        adapters: dep.adapters,
        flashModules: dep.flashModules,
        deployedAtBlock: dep.deployedAtBlock,
      },
    });
    writeFileSync(reg, `${JSON.stringify(json, null, 2)}\n`);
    written.push(reg);
  }
  return written;
}
