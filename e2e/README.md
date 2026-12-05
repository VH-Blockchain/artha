# @arb/e2e: end-to-end scenario (P7.1)

Playwright drives the real dashboard, API and worker against **chain 31338, the local DEX fixture**: plain
anvil plus two Uniswap-V2-style DEXes (CREATE2 pairs, 0.3% fee), WETH/USDC, a Balancer-style flash lender,
Multicall3 and the platform contracts. Everything is deployed by anvil's unlocked dev account #9 in a fixed
order, so every address is deterministic and committed in `packages/config/networks/31338.json`. No external
RPC, no private keys.

```bash
pnpm --filter @arb/contracts build                 # artifacts the fixture deploys
pnpm --filter @arb/e2e exec playwright install chromium   # once (or E2E_CHANNEL=chrome for an installed Chrome)
DATABASE_URL=… REDIS_URL=… pnpm --filter @arb/e2e test:e2e
```

The global setup (`src/stack.ts`) starts anvil on 8546, deploys the fixture, migrates and seeds a throwaway
`e2e` schema, flushes Redis db 13, then starts the API (4100), worker and Vite (5174). Service and browser
logs are in `e2e/.stack-logs/`; failure traces and videos in `e2e/test-results/`.

## The 11 steps (`tests/arbitrage.spec.ts`)

| Step                   | How                                                                                                                                                                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 Connect wallet       | Injected EIP-1193 test wallet (`src/wallet.ts`) forwarding to anvil, which signs for its dev accounts. RainbowKit → Browser Wallet → SIWE                                                                                                               |
| 2 Discrepancy          | The whale sells 50 WETH on SushiSwap through the fixture router                                                                                                                                                                                         |
| 3 Detect               | The worker (indexer → price monitor → engine) creates the opportunity; it shows on /opportunities                                                                                                                                                       |
| 4 Expected profit      | The row shows the backend's estimated net USD with the ESTIMATED badge                                                                                                                                                                                  |
| 5 Simulation           | Terminal → Simulate: `eth_call` of the real transaction, SIMULATED badge                                                                                                                                                                                |
| 6 Authorize            | The user creates their executor and signs in the browser                                                                                                                                                                                                |
| 7–8 Swaps + min profit | Receipt decoded: `ArbExecuted`, `profit ≥ minProfit` from the calldata                                                                                                                                                                                  |
| 9 Revert variant       | The user raises the minimum profit (enforced on-chain as `minProfit`); a front-runner, run by the wallet right before broadcasting, moves the price within every per-hop min-out but below the floor; the transaction reverts with `InsufficientProfit` |
| 10 Records             | The tracker settles both: CONFIRMED with a REALIZED record, REVERTED with the decoded reason                                                                                                                                                            |
| 11 UI                  | History shows the realized profit and the revert status                                                                                                                                                                                                 |

## Offline demos

`pnpm --filter @arb/e2e chain` starts the same fixture on 8546 and keeps it running. Set
`RPC_URLS_31338=http://127.0.0.1:8546` for the API and worker, choose "Local DEX fixture" in the wallet,
and move prices with any anvil account.

## Load test (P7.8) and failure drills (P7.6)

```bash
DATABASE_URL=… REDIS_URL=… pnpm --filter @arb/e2e load     # k6: 500 WS clients + 100 HTTP req/s (needs k6)
pnpm --filter @arb/e2e drills                              # needs Docker: own Postgres + Redis containers
```

- `load` starts the stack without the dashboard, keeps prices moving with whale swaps (so the WS fan-out
  carries real opportunity events), runs `load/api-ws.k6.js` and writes `.stack-logs/k6-summary.json`.
  The global rate limit is raised for the run because every k6 client shares one IP; limiting itself is
  covered by the API integration tests. Results: [`docs/load-test.md`](../docs/load-test.md).
- `drills` uses containers named `arb-drill-pg` (:55432) and `arb-drill-redis` (:56379), plus a TCP proxy
  in front of anvil. It cuts the RPC, SIGKILLs the worker with a pending transaction, restarts Redis and
  restarts Postgres, then writes `.stack-logs/drills.json`. Results:
  [`docs/failure-drills.md`](../docs/failure-drills.md).
