# Network registry

One JSON file per chain, validated by `src/networks.ts` (Zod) at import time.

## Status (P1.4)

| Chain | `verified` | DEXes | Flash loans | Tokens |
|---|---|---|---|---|
| Ethereum (1) | ✅ | Uniswap V2, SushiSwap V2, Uniswap V3 | Balancer V2, Aave V3 | WETH, USDC, USDT, WBTC |
| Arbitrum One (42161) | ✅ | Uniswap V2, SushiSwap V2, Uniswap V3 | Balancer V2, Aave V3 | WETH, USDC |
| Base (8453) | ✅ | Uniswap V2, SushiSwap V2, Uniswap V3 | Balancer V2, Aave V3 | WETH, USDC |
| Optimism, Polygon, BSC, Sepolia, local | ❌ | none yet (ADR-006) | none | none |

## Rules

1. **Never guess an address** (REQ-NET-03). Copy it from the protocol's or issuer's official docs, official repo or official SDK, and put that URL in `source`.
2. Addresses must be **EIP-55 checksummed**, or validation fails. Sources often print lowercase: checksum with `viem`'s `getAddress()`, never by hand.
3. Then prove it on-chain:
   ```bash
   pnpm registry:verify                                   # every verified chain, RPC from RPC_URLS_<id> in .env
   pnpm registry:verify --chain 8453 --rpc 8453=https://mainnet.base.org   # one chain, explicit RPC
   ```
   It checks: code at each address; `router.factory()` = factory and `router.WETH()` = `wrappedNative` (V2); every V3 fee tier enabled and `factory()`/`WETH9()` on SwapRouter02 and QuoterV2; Balancer `vault.WETH()`; Aave pool ↔ addresses provider; token `decimals()` and `symbol()`. Read-only calls only.
4. Set `"verified": true` only when a chain's entries pass both steps. The schema refuses protocol entries on an unverified chain.
5. Never assume a DEX or flash-loan provider exists on every chain. Same name ≠ same address: Uniswap V3 on Base differs from Ethereum/Arbitrum.

## Field notes

- `gas.l1DataFee`: how L2s charge for L1 data. `op-stack` (Base, Optimism) is a separate fee from the `GasPriceOracle` predeploy; `arbitrum` is folded into `gasUsed`. The gas estimator (P3.6) must include it.
- Flash-loan **fees are not stored**: they change by governance and are read on-chain when quoting (Aave `FLASHLOAN_PREMIUM_TOTAL`, Balancer protocol fee collector).
- `multicall3`: canonical Multicall3 (source: https://github.com/mds1/multicall3); its presence on each chain is proven on-chain, not assumed.
- `gas.l1FeeOracle`: Base `GasPriceOracle` predeploy, Arbitrum `NodeInterface` (0xC8, virtual: `eth_call` only).
- `uniswap-v3.router` is **SwapRouter02**, `quoter` is **QuoterV2**.
- Sushi V2 addresses come from Sushi's official SDK (`sushi` on npm, published by sushi-labs) because the docs page renders them client-side.
- `tokens[].decimals` is checked on-chain, never trusted from a page.
