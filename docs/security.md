# Security review & threat model (P7.2)

Scope: the contracts (`contracts/src`), API (`apps/api`), workers and execution (`apps/worker`,
`packages/execution`), engine and adapters, and the dashboard (`apps/web`). The review was done against the
BUILD_PLAN §18 checklist. Every claim below points to the code or test that backs it. This is an internal
review. **An external smart-contract audit is still required before mainnet funds** (BUILD_PLAN §20).

Related: [`docs/failure-drills.md`](failure-drills.md) (P7.6), [`docs/load-test.md`](load-test.md) (P7.8),
[`docs/engineering-rules.md`](engineering-rules.md) (golden rules), [`docs/runbooks/`](runbooks/).

## 1. Assets and trust boundaries

| Asset | Where it lives | Who may move it |
|---|---|---|
| User funds in an executor | The user's own ArbExecutor clone | Owner only (`withdraw`, `rescueNative`); operator may only trade within on-chain limits |
| User wallet funds | The user's wallet | The user. An executor can pull only what the user approved (exact amount by default) |
| Flash-loaned funds | Balancer / Aave, inside one transaction | Repaid in the same transaction or the whole transaction reverts |
| Operator key | Env in dev (`OPERATOR_KEY_SOURCE=env-dev-only`), KMS in staging/production (Phase 8) | The execution worker |
| Sessions / API keys | Redis (refresh tokens), Postgres (SHA-256 key hashes) | The API |

Trust boundaries: browser ↔ API (untrusted input, Zod validated), API/worker ↔ RPC (untrusted data,
cross-checked), worker ↔ chain (every trade re-simulated, bounded on-chain), platform ↔ user executor
(the platform is never owner).

## 2. STRIDE

| Component | Threat (STRIDE) | Mitigation | Evidence |
|---|---|---|---|
| Dashboard | **S**poofing a user | SIWE (EIP-4361): single-use nonce, domain, URI and chainId checks; connecting is not signing in | `apps/api/src/auth/siwe.ts`, `auth.test.ts` |
| Dashboard | **T**ampering with what is signed | Sign-review panel shows the simulated result, min profit, deadline and worst case; stale or demo results cannot be signed | `SignReviewPanel.tsx`, `components.test.tsx`, E2E step 5 |
| Dashboard | **I**nfo disclosure via XSS | React escaping, no `dangerouslySetInnerHTML` / `eval` (golden rule 7), access token in memory only | `scripts/check-golden-rules.sh` |
| API | **S**poofing (stolen token) | 15-min HS256 access JWT; refresh rotation with reuse detection; signing-key rotation via `JWT_SECRET_PREVIOUS` | `jwt.ts`, `refresh.ts`, `auth.test.ts` |
| API | **T**ampering (input) | Zod on every route body/query/params; responses validated by schema | `packages/shared/src/api.ts` |
| API | **R**epudiation | Audit log of every state-changing request (actor, route, outcome) | `apps/api/src/plugins/audit.ts` |
| API | **I**nfo disclosure | Redacted auth headers/cookies in logs; uniform errors (no stack traces); CSP `default-src 'none'`; CORS allowlist | `app.ts`, `app.test.ts` |
| API | **D**oS | Redis-backed rate limits (`RATE_LIMIT_*`, stricter on auth/simulate; fail open if Redis is down); WS drop-oldest queues + heartbeat; load-tested (500 WS + 100 req/s, p95 24 ms) | `app.ts`, `docs/load-test.md` |
| API | **E**levation | RBAC (USER/ADMIN), scoped API keys that cannot manage keys or admin | `principal.ts`, `api.integration.test.ts` |
| Worker / execution | **T**ampering (stale or forged opportunity) | Re-simulate from the operator at the latest block (`eth_call` of the exact tx) before signing | `execute.ts`, `execution.integration.test.ts` |
| Worker / execution | **E**levation (operator over-reach) | On-chain operator limits (per-token size, daily cap, expiry), checked before signing; risk service limits | `ArbExecutor.setOperator`, `risk.ts` |
| Worker / execution | **D**oS / loss loops | Circuit breaker after 3 consecutive reverts; global and per-user kill switches | `risk.ts`, `killswitch.ts` |
| Contracts | **E**levation (unauthorized calls) | `Ownable2Step`; operator gated + limited; flash callbacks verify provider **and** initiator **and** in-flight hash; V3 callback verifies the pool via CREATE2 | `ArbExecutor.sol`, `flashloan/*.sol`, `UniswapV3Adapter.sol`, security tests |
| Contracts | **T**ampering (reentrancy) | `ReentrancyGuardTransient`; balance-delta accounting; final balance invariant | `test-foundry/` security + invariant suites; nightly campaign 10k invariant runs (640k calls) + 20k fuzz runs per test (P7.3) |
| RPC | **T**ampering / inconsistency | RPC pool with failover and a lag guard (`maxLagBlocks`); state read at one pinned block | `packages/chain/src/rpc-pool.ts` |
| Secrets | **I**nfo disclosure | Env/secret manager only; golden rule 4; gitleaks over full history in CI; `.env` never committed | `ci.yml`, `check-golden-rules.sh` |
| Supply chain | **T**ampering | Frozen lockfile; `pnpm audit` (prod, high+) in CI; Dependabot weekly | `ci.yml`, `.github/dependabot.yml` |

## 3. §18 checklist

### Contracts

| Item | Status | Evidence |
|---|---|---|
| SafeERC20, ReentrancyGuard, Pausable, Ownable2Step | ✅ | `ArbExecutor` inherits all four; `ExecutorFactory` is `Ownable2Step` |
| No arbitrary external call / delegatecall | ✅ | Only allowlisted adapters and flash modules are called (ADR-008); slither 0 high/medium |
| Token & adapter allowlists; pools validated against canonical factory (CREATE2) | ✅ | `setAllowedToken` / `setAdapter`; V2/V3 adapters recompute pool addresses from factory + init-code hash; off-chain `checkFactoryAuthenticity` |
| Per-hop min-out, global min-profit, deadline | ✅ | `HopOutputTooLow`, `InsufficientProfit`, `DeadlineExpired`; E2E step 9 trips `InsufficientProfit` |
| Balance-delta accounting (fee-on-transfer) | ✅ | Pull is checked against the received delta; final `BalanceInvariant`; fee-on-transfer and rebasing tokens rejected in tests |
| Exact approvals, reset to 0; unlimited only with opt-in + warning | ✅ | The executor never grants approvals (adapters are paid by transfer). User → executor approval is exact by default; unlimited needs an explicit warning (`terminal.test.tsx`) |
| Flash callbacks verify provider **and** initiator / in-flight flag | ✅ | Transient `_initiator` + expected-hash checks in both modules |
| V3 swap callback verifies the pool from the factory | ✅ | `PoolNotFromFactory` |
| Rescue functions owner-only, evented | ✅ | `rescueNative` / `withdraw` `onlyOwner`; `Rescued`, `Withdrawn` events |
| Owner = multisig in production; guardian can pause only | ⏳ Phase 8 | Contracts support it (`guardianPause` only pauses). Deploying with a multisig owner is a Phase 8 release gate |
| Operator limits enforced on-chain | ✅ | Per-token `maxTradeSize`, `dailyCap`, `expiry`; fork test proves refusal |

### Off-chain

| Item | Status | Evidence |
|---|---|---|
| Never request/store users' keys or seed phrases | ✅ | Golden rule 6 (no such fields in API/DB/UI); wallets sign client-side |
| Operator key in KMS/HSM, per environment, rotation runbook | ⏳ Phase 8 for KMS | Env key refused outside dev/test (`env-dev-only`); `docs/runbooks/operator-key-rotation.md` |
| SIWE nonce single-use, domain & chainId checks | ✅ | Atomic DEL of the nonce; domain/URI/chain checks (`auth.test.ts`, integration tests) |
| API keys hashed, scoped, revocable | ✅ | SHA-256 at rest, scopes per route, revocation |
| Rate limiting, CORS, Helmet, Zod everywhere | ✅ | `app.ts`: rate limit (configurable), CORS allowlist, Helmet + CSP, Zod type provider |
| Secrets only via env/secret manager; gitleaks in CI | ✅ | `ci.yml` (gitleaks over full history), golden rule 4 |
| RPC: multiple providers, lag/consistency check, SSRF guard on user RPC URLs | ✅ | RPC pool failover + lag guard. **No SSRF surface:** user RPC URLs never leave the browser; the server only uses operator-configured `RPC_URLS_<chainId>` (golden rule 7 note) |
| On-chain prices for execution; off-chain only for USD display; staleness limits | ✅ | Engine and simulation price from pool states; `isStale` + `expiresAt`; USD is display |
| Re-simulate immediately before every execution | ✅ | Manual: `/arbitrage/execute` re-simulates and refuses a failing `eth_call`. Automated: `runExecution` re-simulates from the operator |
| Private submission where supported | ✅ | `PRIVATE_RELAY_URL_<chainId>`; **required** in staging/production on public-mempool chains (P7.4) |
| Audit log; kill switch (global + per user) | ✅ | `audit.ts`; `/admin/kill-switch`, `/me/kill-switch` |
| Circuit breaker after N consecutive reverts | ✅ | 3 reverts pause the strategy (`execution.integration.test.ts`) |

## 4. Named threats and mitigations

| Threat | Mitigation | Residual risk |
|---|---|---|
| Sandwich / front-running | Per-hop min-out (slippage bps), on-chain min profit (including the user's own floor, gas-adjusted), chain-time deadlines (2 blocks; + 60 s for a human signature), private relay required for automated trades on public-mempool chains | **Reduced, not eliminated.** A manual user's wallet broadcasts publicly unless their wallet uses a protected RPC |
| MEV extraction (back-running, priority-fee wars) | Profit model deducts gas at base fee + the priority fee actually used; the contract reverts below `minProfit`, so the worst case is the gas of a reverted tx | Competitive: opportunities may vanish (see BUILD_PLAN §20) |
| Malicious tokens | Allowlists (registry + on-chain); `TokenSafetyService` probes transfers (fee-on-transfer, blacklist, proxies) before a token is used | Upgradeable tokens can change after the probe; re-probed weekly |
| Fake pools | Pools must be produced by the registry factory (CREATE2 recomputation on-chain and `factory()` cross-check off-chain) | — |
| Liquidity manipulation | Minimum pool liquidity (USD) for indexing; price impact and risk score; exact AMM math on fresh state | Thin long-tail pools are filtered, not banned |
| Oracle manipulation | No external oracle decides a trade: profit is exact AMM math + `eth_call`; USD values are display only | A manipulated USD display could mislead a user's USD floor (on-chain token amounts still hold) |
| Stale prices | State pinned at one block; opportunities expire by block age and wall clock; simulation at the latest block; UI refuses to sign a stale simulation (30 s / edited inputs) | — |
| RPC inconsistency | Lagging endpoints excluded; failover; reads pinned to a block; receipts confirmed N blocks | A single malicious provider could withhold data (operators should use ≥ 2 providers) |
| Reentrancy | `ReentrancyGuardTransient`, balance deltas, invariant test (start token never decreases) | — |
| Unauthorized calls | Owner/operator modifiers; callbacks verify sender + initiator + in-flight hash | — |
| Approval exploits | Executor holds no approvals; user approvals exact by default; Settings lists and revokes allowances | Users can still opt into unlimited approvals (warned) |
| Replay | SIWE nonce single-use + domain + chainId; tx nonces managed per operator with a Redis lock; EIP-155 chainId in every tx; refresh-token reuse revokes the family | — |
| Profit-estimation errors | Every figure is labeled ESTIMATED / SIMULATED / REALIZED; REALIZED comes only from receipts; the contract enforces min profit | Gas can exceed the estimate if base fee spikes (bounded by `maxFeePerGas` and risk limits) |

## 5. MEV review (P7.4)

- **Min-out per hop:** every hop carries `minAmountOut = expectedOut × (1 − maxSlippageBps)`; the contract
  reverts with `HopOutputTooLow` otherwise.
- **Deadlines:** from the head block's timestamp: two blocks when the operator signs; two blocks plus a 60 s
  signing window when a person signs in a wallet (`deadlineFor`, `policy.test.ts`). The value is returned to
  the dashboard and shown before signing. Previously a flat 300 s.
- **Private relay by default:** staging/production refuse automated trades on public-mempool chains
  (Ethereum, BSC, Polygon) unless `PRIVATE_RELAY_URL_<chainId>` is set, or `ALLOW_PUBLIC_MEMPOOL=true` is
  set explicitly. L2s with a sequencer have no public mempool.
- **Threshold covers the priority fee:** the profit calculator deducts gas at `baseFee + priorityFee`, the
  same priority fee placed in the transaction. The on-chain floor (`minProfit`) adds that gas cost to the
  user's or strategy's net minimum, so a trade reverts rather than net less than the floor after gas.
- **Statement:** private submission and these guards **reduce** MEV risk; they do **not eliminate** it.
  Builders and relays can still reorder or censor, and a manual user's own wallet decides how their
  transaction is broadcast.

## 6. Findings of this review

Severity: High = loss of funds or control; Medium = exploitable loss or bypass of a safety control under
realistic conditions; Low = defense in depth; Info = availability or correctness without security impact.

| # | Severity | Finding | Status |
|---|---|---|---|
| F1 | Medium | Transaction deadline was a flat 300 s, a long window for front-running and stale execution | **Fixed** (`450d244`): chain-time, 2 blocks (+60 s for a human signature) |
| F2 | Medium | Automated trades could be sent to a public mempool in production | **Fixed** (`450d244`): relay required on public-mempool chains in staging/production |
| F3 | Medium | The Terminal's "minimum net profit" was a UI-only check: the contract enforced only 50% of the estimate | **Fixed** (`24f7bfb`): the user's floor becomes the contract's `minProfit` |
| F4 | Low | The on-chain floor ignored gas, so "net" minimums were met before gas | **Fixed** (`24f7bfb`) |
| F5 | Low | No Content-Security-Policy on API responses | **Fixed** (`f81bc1d`) |
| F6 | Low | No signing-key rotation path for access JWTs | **Fixed** (`f81bc1d`): `JWT_SECRET_PREVIOUS` |
| F7 | Low | Vulnerable transitive dependencies (`ws`, `effect`, `uuid`) | **Fixed** (`f81bc1d`) via overrides; 3 browser-only advisories accepted (§7) |
| F8 | Low | The Terminal offered wallet actions with a cookie-restored session but no connected wallet | **Fixed** (`24f7bfb`) |
| F9 | Info | After boot the price monitor cached an empty pool set for 30 s | **Fixed** (`b7a0d1b`) |
| F10 | Low | A Redis outage turned every API request into a 500 (the rate limiter's store failed) | **Fixed** (P7.6): rate limiting fails open during a Redis outage (D4) |
| F11 | Low | After an RPC outage, a single-provider chain stayed blind for the whole 30 s cool-down | **Fixed** (P7.6): half-open RPC breaker (D1) |
| F12 | Info | A detection that failed to persist during a database outage was lost until the next full refresh | **Fixed** (P7.6): commit-on-success + engine retry (D6) |
| F13 | Info | Database outages surfaced as 500 instead of a retryable 503; an outage could switch the log query mode permanently; `/health` skipped local chains; slow cold-start detection | **Fixed** (P7.6): D2, D3, D5, D7 in [failure-drills.md](failure-drills.md) |

**Open high/medium findings: none.** Deployment requirements tracked for Phase 8 (not code defects):
multisig owner, KMS-held operator key, and an external audit before mainnet.

## 7. Accepted dependency advisories

Listed in `package.json` → `pnpm.auditConfig.ignoreGhsas`, so CI's `pnpm audit --audit-level high` stays
meaningful:

| Advisory | Package (path) | Why accepted |
|---|---|---|
| GHSA-qr28-fpjm-wq7f, GHSA-vcc3-ghjq-m6fr | `decode-uri-component@0.2.2` (WalletConnect SDK → `query-string@7`) | Browser-only DoS on malformed URI input. The fix is ESM-only and breaks `query-string@7`'s `require`. Only reached when WalletConnect is configured |
| GHSA-mrhx-c7xc-m3w5 | `zod@3.x` inside the WalletConnect/Reown SDK | Browser-only memory exhaustion on oversized collections. The fix exists only in zod 4, which that SDK does not support. Our own validation uses zod 4.6.7 (patched) |

Re-check on every Dependabot update; remove each exception once the SDK ships a fixed version.

## 8. Re-running the review

```bash
pnpm check:rules                        # golden rules 1, 4, 6, 7
pnpm exec oxlint --type-aware --deny-warnings
pnpm audit --prod --audit-level high
docker run --rm -v "$PWD:/repo" ghcr.io/gitleaks/gitleaks:v8.28.0 git /repo --no-banner --redact
(cd contracts && slither . --config-file slither.config.json --fail-medium)
pnpm test && pnpm --filter @arb/e2e test:e2e
```
