# @arb/chain

Everything that talks to an RPC node.

| Export | Task | What |
|---|---|---|
| `RpcPool`, `createRpcPool(chainId)` | P2.1 | Endpoints from `RPC_URLS_<id>` in priority order. Failover on network errors, timeouts, 429/5xx; **reverts are not retried** (another node would say the same). Per-endpoint token-bucket rate limit, exponential backoff with full jitter, circuit breaker (bench after N consecutive failures). URLs are redacted in errors and stats. |
| `RpcPool.pin()`, `.pinned(block)` | P2.2 | Consistency guard: tracks each endpoint's head; skips endpoints > `maxLagBlocks` behind; a read at block N never goes to an endpoint below N. `pin()` returns one block + a client that rewrites `latest` to it, so a whole evaluation cycle reads one block. |
| `multicall()` | P2.3 | Multicall3 `aggregate3` with per-call `allowFailure`, chunking, bounded concurrency; a chunk that fails as a whole is split in half until the culprit is isolated. |
| `getFeeQuote()` | P2.4 | EIP-1559 from `eth_feeHistory`: next block's base fee, median tip, `maxFeePerGas`. |
| `estimateL1DataFee()` | P2.4 | L2 data cost: OP-stack `GasPriceOracle.getL1Fee`, Arbitrum `NodeInterface.gasEstimateL1Component` (registry `gas.l1DataFee` / `l1FeeOracle`). |
| `probeRpc()` | P1.8 | Health check used by `/api/v1/health`. |

The Multicall3 and L1-fee-oracle addresses live in the network registry and are proven on-chain by `pnpm registry:verify`.
