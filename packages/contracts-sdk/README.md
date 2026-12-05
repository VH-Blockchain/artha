# @arb/contracts-sdk

Typed ABIs (`as const`) of the deployed contracts, generated from the forge build (P4.14):

| Export | Contract |
|---|---|
| `arbExecutorAbi` | ArbExecutor |
| `executorFactoryAbi` | ExecutorFactory |
| `uniswapV2AdapterAbi`, `uniswapV3AdapterAbi` | DEX adapters |
| `balancerFlashLoanAbi`, `aaveV3FlashLoanAbi` | flash-loan modules |
| `FundingMode` | `IArbExecutor.FundingMode` enum values (`USER` 0, `INTERNAL` 1, `FLASH_BALANCER` 2, `FLASH_AAVE` 3) |

Regenerate after changing a contract: `pnpm --filter @arb/contracts forge:build && pnpm --filter @arb/contracts export-abis`. `src/abis.test.ts` fails if `src/generated/abis.ts` drifts from the build (CI builds contracts before tests).

Per-network addresses live in the network registry (`packages/config/networks/<chainId>.json` → `deployments`), written by the deploy script for real networks.
