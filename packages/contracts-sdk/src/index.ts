/**
 * @arb/contracts-sdk (P4.14): typed ABIs of the deployed contracts, generated from the forge build
 * (`pnpm --filter @arb/contracts export-abis`), plus the ABI-level enums. Per-network addresses live in
 * the network registry (`packages/config/networks/<chainId>.json` → `deployments`).
 */
export * from "./generated/abis";

/** IArbExecutor.FundingMode: the contract enum order is part of the ABI. */
export const FundingMode = { USER: 0, INTERNAL: 1, FLASH_BALANCER: 2, FLASH_AAVE: 3 } as const;
export type FundingModeName = keyof typeof FundingMode;
