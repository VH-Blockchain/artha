# Accounts & Credentials

> Expands [BUILD_PLAN.md §5.2](../../BUILD_PLAN.md#52-accounts--credentials-you-will-need). Run **`pnpm preflight --phase N`** to see what phase N needs and to test what you've configured against the real services.
> Provider names, free tiers and dashboard URLs change. Confirm the details on the provider's site when you sign up.

## Overview

| # | Credential | Needed from | `.env` variable(s) | What `pnpm preflight` verifies |
|---|---|---|---|---|
| 1 | [RPC provider](#1-rpc-provider) (Ethereum + one L2) | **Phase 2** | `RPC_URLS_1`, `RPC_URLS_42161` and/or `RPC_URLS_8453` | each URL answers with the right chainId; warns if there's no fallback |
| 2 | [Archive RPC](#2-archive-rpc) for pinned fork tests | **Phase 2** | `FORK_RPC_URL`, `FORK_BLOCK_NUMBER` | mainnet chainId; block not in the future; historical state readable |
| — | [Price data](#price-data) | Phase 3 | none (on-chain); `COINGECKO_API_KEY` optional | presence only |
| 3 | [WalletConnect project ID](#3-walletconnect-project-id) | Phase 6 | `VITE_WALLETCONNECT_PROJECT_ID` | 32-char hex format |
| 4 | [Private relay](#4-private-relay) | Phase 5 | `PRIVATE_RELAY_URL_1` | answers on chainId 1 (a warning only if it doesn't serve reads) |
| 5 | [Etherscan API key](#5-etherscan-api-key) | Phase 8 | `ETHERSCAN_API_KEY` | format only (the key isn't sent anywhere) |
| 6 | [Testnet ETH](#6-testnet-eth) | Phase 8 | `RPC_URLS_11155111`, `DEPLOYER_ADDRESS` | deployer balance > 0 on Sepolia |
| 7 | [Secret manager](#7-secret-manager) | Phase 8 | `OPERATOR_KMS_KEY_ID` | presence |

**Phase 1 needs no external accounts.** Everything runs on local Postgres, Redis and anvil.

## Ground rules (golden rules 4 and 6)

1. Secrets live only in `.env` (git-ignored, `chmod 600`) or a secret manager. Never in code, issues, chat or screenshots.
2. **Never put a secret in a `VITE_*` variable.** Those are compiled into the public browser bundle. The only `VITE_` credential is the WalletConnect project ID, which is public by design. Preflight checks this.
3. Use **separate keys per environment** (dev / staging / prod), so a leaked dev key can't touch production quotas.
4. RPC and API keys are used **by the backend only**. Where the provider allows it, restrict each key to your server IPs.
5. Rotate any key that was ever exposed. Deleting the commit is not enough.
6. Nothing here is a *user's* key. The platform never asks users for private keys or seed phrases.

---

## 1. RPC provider

**Why:** reading pool state every block, simulations (`eth_call`), gas estimation, and later submitting transactions.

**What to get:** HTTPS endpoints for **Ethereum mainnet** and **one L2** (Arbitrum One or Base, ADR-006), ideally from **two different providers** so the RPC pool can fail over (P2.1).

| Provider (examples) | Notes |
|---|---|
| Alchemy, Infura, QuickNode, Chainstack, dRPC, Ankr | All offer free tiers with compute or request limits. Check WebSocket (`eth_subscribe`) and archive support on your plan |

**Steps**
1. Create an account and an app/project for each network.
2. Copy the HTTPS URL into `.env`, in priority order, comma-separated:
   ```dotenv
   RPC_URLS_1=https://<provider-a-mainnet-url>,https://<provider-b-mainnet-url>
   RPC_URLS_42161=https://<provider-a-arbitrum-url>
   ```
3. Restrict the key to your IPs if the dashboard allows it.
4. Run `pnpm preflight --phase 2`.

**Sizing:** Phase 2 indexing and per-block multicalls are request-heavy. Free tiers are fine for development. Expect to need a paid tier when the engine runs continuously (Phase 3+). Keep an eye on the provider's usage dashboard.

## 2. Archive RPC

**Why:** fork tests run `anvil --fork-url $FORK_RPC_URL --fork-block-number $FORK_BLOCK_NUMBER` so results are **deterministic** (ADR-006). Reading state at an old block needs an **archive** node; a full node keeps only the last ~128 blocks.

**Steps**
1. Use a mainnet endpoint whose plan includes archive access (often the same provider as §1).
2. Pick a block and pin it:
   ```bash
   cast block-number --rpc-url "$FORK_RPC_URL"     # e.g. use a recent block
   ```
   ```dotenv
   FORK_RPC_URL=https://<archive-capable-mainnet-url>
   FORK_BLOCK_NUMBER=<that block>
   ```
3. Change `FORK_BLOCK_NUMBER` rarely. Fork tests assert exact amounts at that block. anvil caches forked state under `~/.foundry/cache`, so repeat runs are fast and use little quota.

## Price data

Execution decisions use **on-chain** prices (Chainlink feeds or the pools themselves, read through your RPC), so no account is needed (golden rule 2, REQ-SEC-09). A CoinGecko key (`COINGECKO_API_KEY`) is **optional**, only as a fallback for USD display.

## 3. WalletConnect project ID

**Why:** the wallet modal (P6.4) needs a project ID for WalletConnect-compatible mobile wallets. MetaMask and other injected wallets work without it.

**Steps**
1. Sign in to the **Reown** dashboard (WalletConnect's developer platform) and create a project.
2. Copy the 32-character **Project ID**:
   ```dotenv
   VITE_WALLETCONNECT_PROJECT_ID=<32 hex chars>
   ```
3. In the project's settings, add allowed domains: `localhost` for dev, plus your staging and prod domains later.

The ID is public (it ships in the frontend). The domain allowlist is what stops others from using it.

## 4. Private relay

**Why:** sending Ethereum transactions privately reduces, **but does not eliminate**, front-running and sandwich risk (ADR-013).

| Relay (examples) | Account? |
|---|---|
| Flashbots Protect RPC | No key needed for basic use |
| MEV Blocker | No key needed for basic use |

```dotenv
PRIVATE_RELAY_URL_1=<relay RPC URL from its official docs>
```

L2s (Arbitrum, Base, Optimism) submit straight to the sequencer, so no relay variable is needed.

## 5. Etherscan API key

**Why:** verifying deployed contracts (P8.7) so users can read the source.

**Steps:** create an account on Etherscan → **API Keys** → add a key → `ETHERSCAN_API_KEY=...`. Etherscan's current (V2) API is meant to accept one key across the chains it supports. Confirm this for each target chain when you get to Phase 8.

## 6. Testnet ETH

**Why:** deploying to Sepolia for staging (P8.7).

**Steps**
1. Create a **dedicated deployer** account. Keep its key in Foundry's encrypted keystore, never in `.env`:
   ```bash
   cast wallet new                                  # or use a hardware wallet
   cast wallet import deployer --interactive        # stored encrypted in ~/.foundry/keystores
   ```
2. Put only the **public address** in `.env`:
   ```dotenv
   DEPLOYER_ADDRESS=0x...
   RPC_URLS_11155111=https://<sepolia-url>
   ```
3. Fund it from a Sepolia faucet. Several RPC providers and cloud platforms run one; some require a small mainnet balance or a login.
4. `pnpm preflight --phase 8` shows the balance.

## 7. Secret manager

**Why:** in staging and production the **automated-mode operator key** must never sit in a file (ADR-010). It is created inside a KMS and is non-exportable. The backend asks the KMS to sign. The same store holds the JWT secret, RPC keys and DB password.

| Option | secp256k1 signing |
|---|---|
| AWS KMS | yes (ECC secp256k1 key spec) |
| Google Cloud KMS | yes (secp256k1 signing algorithm) |
| HashiCorp Vault | via a plugin |

Which one to use is decided in Phase 8 and recorded as an ADR. Until then, development uses `OPERATOR_KEY_SOURCE=env-dev-only` with an **anvil test key**. The env validation refuses that setting outside development and test.

```dotenv
OPERATOR_KEY_SOURCE=kms
OPERATOR_KMS_KEY_ID=<key id / ARN / resource name, not the key>
```
