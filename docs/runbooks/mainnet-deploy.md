# Runbook: deploy Artha contracts to a mainnet / L2 network

Supported targets: any **verified, non-local** registry network, today Arbitrum One (42161) and Robinhood
Chain (4663). The deploy script reads the registry (`packages/config/networks/<chainId>.json`) and deploys one
adapter per DEX, one module per flash-loan provider, the ArbExecutor implementation and the ExecutorFactory.

| Network | DEX adapters | Flash modules |
|---|---|---|
| Arbitrum One (42161) | Uniswap V2, SushiSwap V2, Uniswap V3 | Balancer, Aave V3 |
| Robinhood Chain (4663) | Uniswap V2 (official Uniswap feed, verified on-chain) | none yet |

### Cost: dominated by the L1 data fee, and volatile

On Arbitrum and Arbitrum Orbit chains (Robinhood Chain), deploying a contract pays for posting its bytecode to
the parent chain. That is charged as extra gas, scales with contract size (ArbExecutor is 14.6 KB), and moves
with Ethereum's data price. Measured on 2026-12-05:

| | Quiet L1 (≈ 1 h earlier) | Busy L1 (L1 base fee ≈ 7.8 gwei) |
|---|---|---|
| Robinhood: UniswapV2Adapter (actual receipt) | 2,246,339 gas (1,622,871 of it L1) ≈ 0.000048 ETH | — |
| Robinhood: ArbExecutor + ExecutorFactory | ≈ 16.3M gas ≈ 0.00034 ETH | ≈ 325M gas ≈ 0.0067 ETH |
| Arbitrum One: full deployment | — | ≈ 74.7M gas ≈ 0.0035 ETH |

The script's dry run uses **live** estimates (NodeInterface `gasEstimateComponents` on Nitro chains, else
`eth_estimateGas`) and refuses to start unless the balance covers the estimate with 50% headroom. If L1 is busy,
waiting for a quieter period can cut the cost by 10–20×. Local execution gas (≈ 5.5M) is a small fraction.

## Rules

- **Deployer key:** given only in the environment of the one command. Never in `.env`, never in a file, never
  committed. Treat a key that was ever pasted into chat or a ticket as exposed: use it as a throwaway deployer
  holding only the gas it needs.
- **Owner:** `ADMIN_ADDRESS` must be a separate safe wallet, ideally a multisig. The deployer owns the
  factory only long enough to set its defaults, then starts a two-step transfer.
- **Guardian:** `GUARDIAN_ADDRESS` (default: the owner) can only pause executors, never move funds.

## Steps

```bash
pnpm --filter @arb/contracts build                     # artifacts
pnpm registry:verify --chain 4663                       # registry addresses re-checked on-chain

# 1. Dry run: plan, live gas price, balance check (sends nothing)
CHAIN_ID=4663 ADMIN_ADDRESS=0xYourSafe DEPLOYER_PRIVATE_KEY=0x… pnpm --filter @arb/contracts deploy:mainnet

# 2. Deploy
CHAIN_ID=4663 ADMIN_ADDRESS=0xYourSafe DEPLOYER_PRIVATE_KEY=0x… CONFIRM=yes pnpm --filter @arb/contracts deploy:mainnet
```

The live run verifies the result on-chain, then:

- writes `contracts/deployments/<key>-<chainId>.json`;
- merges the addresses into the registry's `deployments` (commit this: the API serves `executorFactory` from it);
- appends `EXECUTOR_FACTORY_<id>`, `ARBEXECUTOR_IMPLEMENTATION_<id>`, `ADAPTER_*_<id>`, `FLASH_MODULE_*_<id>`,
  `DEPLOY_ADMIN_<id>`, `DEPLOY_GUARDIAN_<id>`, `DEPLOYER_<id>` to `.env`.

## 3. Accept ownership (required, right away)

From the `ADMIN_ADDRESS` wallet, call `acceptOwnership()` on the ExecutorFactory (block explorer → Contract →
Write, or `cast send <factory> "acceptOwnership()" --rpc-url … --account <safe>`). Until then the deployer key
still owns the factory. Afterwards, check `owner()` returns the safe and `pendingOwner()` returns `0x0`.

## Resuming a partial deployment

If a run stops partway (e.g. out of gas), already-deployed adapters can be reused instead of paying again:
`REUSE_ADAPTER_<DEX_KEY>=0x…` (e.g. `REUSE_ADAPTER_UNISWAP_V2`). The script accepts it only if the contract's
on-chain immutables (factory, init-code hash, fee) equal what it would deploy.

## Rehearsal

`anvil --chain-id 4663` plus `DEPLOY_RPC_URL=http://127.0.0.1:8545 RECORD=no CONFIRM=yes …` runs the full flow
locally with a throwaway funded key and writes nothing.
