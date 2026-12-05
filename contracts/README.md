# @arb/contracts

Hardhat 3 + Foundry share `src/` (ADR-005). Solidity 0.8.28 (EVM cancun: transient storage), OpenZeppelin v5.

> **Not externally audited. Do not deploy with real funds before a professional audit** (BUILD_PLAN Phase 4 limitation).

## Contracts

| File | Task | What |
|---|---|---|
| `src/ArbExecutor.sol` | P4.4 | Per-user executor, deployed as an EIP-1167 clone. `executeArb(route, amountIn, minProfit, deadline, mode)` runs 1–4 hops through allowlisted adapters and reverts unless the start token comes back with ≥ `minProfit` above principal (+ flash fee). Funding modes: `USER` (pull from caller, principal + profit returned), `INTERNAL` (deposited balance), `FLASH_BALANCER`, `FLASH_AAVE`. |
| `src/ExecutorFactory.sol` | P4.6 | `createExecutor()` clones the locked implementation; the caller is the owner and current defaults (adapters, tokens, flash modules) are copied in. `guardianPause(executor)` is the guardian's only power. |
| `src/adapters/UniswapV2Adapter.sol` | P4.2 | Swaps on the pair directly (no router). The pair must be the CREATE2 address of (factory, tokens). Output is computed from what the pair actually received. One deployment per DEX (Uniswap V2, SushiSwap V2). |
| `src/adapters/UniswapV3Adapter.sol` | P4.3 | Exact-input swap on the CREATE2-computed pool. `uniswapV3SwapCallback` pays only the pool of the swap in progress (transient slot). Partial fills revert. |
| `src/flashloan/BalancerFlashLoan.sol`, `AaveV3FlashLoan.sol` | P4.5 | Shared, stateless lender modules. The callback is accepted only from the lender, only during a loan this module started, and only for the exact (token, amount, data) hash it requested. They repay principal + fee or revert. |
| `src/interfaces/*` | P4.1 | `IArbExecutor` (types, errors, events), `IDexAdapter`, `IFlashLoanProvider`, `IFlashLoanReceiver`, plus minimal external interfaces. |
| `src/probes/TransferProbe.sol` | P2.12 | Never deployed. Injected by `eth_call` state override for token safety checks. |

### Security model (ADR-008 / ADR-010)

- No `delegatecall` and no generic `call(target, data)`. Only allowlisted adapters (by `uint8` id) and flash modules are ever called.
- Each hop transfers exactly `amountIn` to the adapter and measures the executor's **actual balance delta**. The adapter's return value is ignored, so a lying adapter cannot fake output (`HopOutputTooLow`).
- Every route is validated: 1–4 hops, continuous, back to the start token, all tokens and adapters allowlisted.
- Re-entrancy: `executeArb`, `deposit`, `withdraw` and the rescue functions are `nonReentrant` (transient guard). `onFlashLoan` requires the module and hash recorded in transient storage by the in-progress `executeArb`, is single-use, and is checked to have run (`_flashDone`).
- Operator (platform key): never `USER` funding and never withdrawals. It is limited per start token to `maxTradeSize` and a `dailyCap` of volume per UTC day, plus an `expiry`. Every `setOperator`/`revokeOperator` bumps a generation, so old limits and counters never carry over.
- The owner can withdraw and rescue at any time; `renounceOwnership` is disabled so funds can't be orphaned. The guardian can only pause. The implementation is locked (cannot be initialized).
- The final guard after every trade is `balanceAfter ≥ balanceBefore + profit` (`USER`: `≥ balanceBefore`).

### Hop data (encoded by `@arb/dex-adapters` `encodeSwap`)

| Adapter | `Hop.data` |
|---|---|
| UniswapV2Adapter | `abi.encode(address pair)` |
| UniswapV3Adapter | `abi.encode(uint24 fee)` |

`adapterId` is per DEX and comes from the network registry (`dexes[].adapterId`). Init-code hashes are in `dexes[].initCodeHash`; `pnpm registry:verify` proves them on-chain.

## Tests

| Command | What |
|---|---|
| `pnpm test` (`forge test`) | Unit (`ExecutorUnit`), security (`Security`: re-entrancy via token callback, forged V3 callback, forged flash callbacks, silent module, hostile tokens), V2 math vs the 60 vectors captured from the deployed UniswapV2Router02, plus a fuzz against the reference formula, an invariant (start-token balance never decreases across random routes, sizes, modes and minProfit; non-vacuous), and a fuzz showing unprofitable trades always revert. |
| `pnpm test:hardhat` | P4.8 Hardhat + viem suite (node:test): every execution mode, all revert paths, roles, factory, events. |
| `FORK_RPC_URL=… pnpm test:fork` | P4.11 mainnet fork (`--isolate`), addresses from `packages/config/networks/1.json`. A whale dumps WETH into SushiSwap, then the arb runs end to end with Balancer and Aave flash loans and internal funds, against Uniswap V3 and V2. Includes the gas budget test. |
| `pnpm coverage` / `coverage:check` | `forge coverage`; the gate requires ≥ 95% lines per contract. Currently **100% lines, 98.4% statements, 89.5% branches**. |
| `pnpm gas` / `gas:check` | `.gas-snapshot` (unit and security suites), checked in CI with ±2%. |
| `pnpm lint:sol`, `pnpm fmt:check` | solhint (`.solhint.json`, zero warnings) and forge fmt. |
| `pnpm slither` | Slither (`slither.config.json`); CI fails on medium or higher. |

The engine's end-to-end alignment test lives in `packages/engine/test/fork`. It deploys these contracts from `out/` on an anvil fork, encodes the engine's route with the adapters, simulates it with `SimulationService` (eth_call), and executes it through `ArbExecutor` with a Balancer flash loan. The realized profit must equal the engine's estimate to the wei.

### Gas (P4.12, mainnet fork, cold, `--isolate`)

| Route | Gas (excl. 21k intrinsic) | Budget |
|---|---|---|
| 2 × V2 (Sushi → Uniswap V2), internal funds | 229k | 260k |
| V2 + V3 0.05% (Sushi → Uniswap V3), internal funds | 231k | 280k |
| same via Balancer flash loan | +96k | +120k |
| same via Aave V3 flash loan | +166–172k | +200k |

Engine model (`@arb/engine` / `@arb/dex-adapters`): overhead 85k (incl. intrinsic and calldata), V2 hop 90k, V3 hop 100k + 25k per tick crossed, Balancer +100k, Aave +180k. `test_fork_gasBudgets` asserts the model is ≥ the measured gas. In the engine end-to-end test, `executeArb` used 354k against a model of 375k.

## Static analysis (P4.13)

**Slither 0.11.6: 0 high, 0 medium.** 27 low/informational results are reviewed here:

| Detector | Where | Disposition |
|---|---|---|
| reentrancy-balance (high) | `_runHopsMemory`, `executeArb` | **By design** (ADR-008): balances are read before and after the adapter call to measure the real delta. Re-entry into the executor is blocked (transient guard, owner-only setters, transient flash context), and donations can only increase the delta. Suppressed inline with a reason. |
| unused-return (medium) | `adapter.swap`, `getReserves` | **By design**: the adapter's claimed output is never trusted, and `blockTimestampLast` isn't needed. Suppressed inline. |
| incorrect-equality (medium) | `operatorLimit` day bucket | Exact UTC-day comparison is intended. Suppressed inline. |
| uninitialized-local (medium) | `fee` | **Fixed** (explicit `= 0`). |
| missing-zero-check (low) | `guardian` in the factory constructor and setter | Intended: a zero guardian disables guardian pausing. |
| calls-loop, reentrancy-benign/events, timestamp (low) | hop loop, flash module transient resets, deadline/expiry | Inherent to multi-hop execution and deadlines; reviewed. |
| naming-convention, low-level-calls (info) | UPPER_CASE immutables, `rescueNative` | Style choice (solhint `immutable-vars-naming`); the owner-only native rescue is intended. |

solhint (`solhint:recommended` + project rules): 0 errors, 0 warnings.

## Deploy (P4.14)

```bash
pnpm anvil                                   # repo root: plain anvil, or with --fork-url for a mainnet fork
pnpm --filter @arb/contracts deploy:local    # hardhat run scripts/deploy/local.ts --network localhost
```

`scripts/deploy/deploy-core.ts` reads the registry for the connected chain. It deploys one adapter per DEX (by `adapterId`), one module per flash-loan provider, the implementation and the factory, then sets the factory defaults. Output goes to `contracts/deployments/<network>-<chainId>.json` (git-ignored). Writing addresses back into `packages/config/networks/<chainId>.json` (`deployments`) is opt-in (`writeRegistry`) and refused for local networks: a mainnet fork has chainId 1, and its addresses must never land in the mainnet registry. Real networks (keystore-held keys) arrive in Phase 8.

ABIs: `pnpm export-abis` writes `packages/contracts-sdk/src/generated/abis.ts`. A test there fails if the generated file drifts from `forge build`.
