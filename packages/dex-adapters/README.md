# @arb/dex-adapters

| Export | Task | What |
|---|---|---|
| `IDexAdapter`, `PoolMeta`, `PoolState`, `QuoteResult`, `RouteHop`, `PriceMap`, `Ratio` | P2.5 | The contract every DEX implements. The engine depends on these only. |
| `AdapterRegistry` | P2.6 | Adapters keyed by `(chainId, dexKey)`; duplicates are an error. |
| `quoteState`, `spotPriceOf`, `liquidityUsdOf` | P2.5 | Pure helpers the concrete adapters share: exact quotes via `@arb/amm-math`, price impact (bps, rounded up), mid price as a ratio (display only, golden rule 2), in-range USD liquidity. |

| `UniswapV2Adapter` | P2.9 | One class per (factory, router, fee): Uniswap V2 and SushiSwap V2 today. Discovery = `getPair` over allowlisted pairs (+ chunked `PairCreated` logs from `fromBlock`); state = `getReserves`; `quoteOnChain` = router `getAmountsOut`. |
| `UniswapV3Adapter` | P2.10 | Discovery = `getPool` × fee tiers; state = `slot0`, `liquidity`, `tickBitmap` words ±`wordWindow` (default 2), `ticks()` of every initialized tick in them, three multicall rounds all at one block; `quoteOnChain` = QuoterV2. |
| `checkFactoryAuthenticity`, `validatePools` | P2.11 | A pool is used only if the factory maps its tokens (and fee) to exactly that address **and** the pool reports that factory, both tokens are allowlisted or passed token safety, and liquidity ≥ the USD floor. |
| `TokenSafetyService` | P2.12 | Decimals, real transfer via the `TransferProbe` (injected at a pool with an `eth_call` state override, never deployed), rebasing heuristics, blacklist selectors, EIP-1967 / ZeppelinOS proxies. Result shape `TokenRiskFlags` is stored on `Token.riskFlags`. |
| `derivePrices` | — | USD per token from pool states alone: stables = $1, others from the deepest pool against a priced token (display and liquidity filters only). |
| `createAdaptersForNetwork` | — | Registry DEXs → adapters. |

### Decisions

- **Authenticity without CREATE2 hashes.** BUILD_PLAN P2.11 suggests recomputing the CREATE2 address. Asking the registry factory (`getPair`/`getPool`) gives the same guarantee, needs no per-fork init-code hash (Sushi and Uniswap differ), and the extra `pool.factory()` check rejects contracts that only pretend to be pools.
- **`encodeSwap` is final** (`src/encoding.ts`): V2 `abi.encode(pair)`, V3 `abi.encode(uint24 fee)`, with `adapterId` from the registry (one adapter contract per DEX). Hop gas is calibrated on a mainnet fork (P4.12).
- **Blacklist functions and proxies are informational.** USDC and USDT have both, so these flags are shown and scored but never reject a token by themselves. Fee-on-transfer, a failing transfer, odd decimals or rebasing do reject it.

### Tests

- `pnpm --filter @arb/dex-adapters test`: offline unit tests (fakes).
- `FORK_RPC_URL=… [FORK_CHAIN_ID=1] [FORK_BLOCK_NUMBER=n] pnpm --filter @arb/dex-adapters test:fork`: real pools at one pinned block (default head−2). For min(20, all) of the deepest pools, the local `quote()` must equal the router / QuoterV2 to the wei at $100, $10k and $250k sizes. A V3 quote that would leave the fetched tick window is skipped, not compared. It also covers factory authenticity, rejection of a fake pool, and token safety for every registry token. It passed on Ethereum, Arbitrum and Base public RPCs on 2026-12-04.
- `pnpm --filter @arb/dex-adapters probe:sync` after changing `contracts/src/probes/TransferProbe.sol` (a unit test fails if the embedded bytecode drifts from `forge build`).
