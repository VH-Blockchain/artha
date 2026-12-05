import { type Address, isAddress, parseAbi } from "viem";
import type { NetworkConfig } from "@arb/config";
import type { FlashProvider } from "./flash";

/**
 * Current flash-loan fees, read on-chain (they change by governance, so they are never stored in
 * the registry). Overhead gas measured on a mainnet fork in P4.12 (BalancerFlashLoan +96k, AaveV3FlashLoan
 * +172k over the same route with internal funds), rounded up.
 */
export const FLASH_OVERHEAD_GAS = { "balancer-v2": 100_000n, "aave-v3": 180_000n } as const;

const BALANCER_VAULT_ABI = parseAbi(["function getProtocolFeesCollector() view returns (address)"]);
const BALANCER_FEES_ABI = parseAbi(["function getFlashLoanFeePercentage() view returns (uint256)"]);
const AAVE_POOL_ABI = parseAbi(["function FLASHLOAN_PREMIUM_TOTAL() view returns (uint128)"]);

export interface ContractReader {
  readContract(args: {
    address: Address;
    abi: readonly unknown[];
    functionName: string;
    args?: readonly unknown[];
  }): Promise<unknown>;
}

export async function readFlashProviders(net: NetworkConfig, client: ContractReader): Promise<FlashProvider[]> {
  const out: FlashProvider[] = [];
  for (const p of net.flashLoanProviders) {
    try {
      if (p.key === "balancer-v2") {
        // oxlint-disable-next-line no-await-in-loop -- two providers at most
        const collector = await client.readContract({
          address: p.contract,
          abi: BALANCER_VAULT_ABI,
          functionName: "getProtocolFeesCollector",
        });
        if (typeof collector !== "string" || !isAddress(collector)) continue;
        // oxlint-disable-next-line no-await-in-loop -- depends on the previous read
        const feeWad = await client.readContract({
          address: collector,
          abi: BALANCER_FEES_ABI,
          functionName: "getFlashLoanFeePercentage",
        });
        if (typeof feeWad === "bigint")
          out.push({ key: "balancer-v2", feeWad, overheadGas: FLASH_OVERHEAD_GAS["balancer-v2"] });
      } else {
        // oxlint-disable-next-line no-await-in-loop -- two providers at most
        const premium = await client.readContract({
          address: p.contract,
          abi: AAVE_POOL_ABI,
          functionName: "FLASHLOAN_PREMIUM_TOTAL",
        });
        if (typeof premium === "bigint")
          out.push({ key: "aave-v3", premiumBps: premium, overheadGas: FLASH_OVERHEAD_GAS["aave-v3"] });
      }
    } catch {
      // A provider we cannot read is simply not offered this round.
    }
  }
  return out;
}
