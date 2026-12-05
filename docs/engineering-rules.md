# Engineering Golden Rules

These six rules apply to every phase and every PR. Each one says **what** the rule is, **why** it exists, **how** it is enforced and **what to do instead**.

---

## Rule 1 — No floating point for money

| | |
|---|---|
| **Rule** | Token amounts are `bigint` (raw base units) in TypeScript, `uint256` in Solidity and `NUMERIC(78,0)` in Postgres. USD values are `NUMERIC(38,18)`. `decimal.js` is used only at the display/reporting edge. |
| **Why** | `Number` loses precision above 2^53 (about 9e15). 1 ETH = 1e18 wei, so float math silently corrupts amounts and profit figures. |
| **Enforced by** | `scripts/check-golden-rules.sh` (bans `parseFloat`, `parseInt`, `Number(`, `toFixed(` and `Math.round/floor/ceil/pow` in money-path packages), code review, and Prisma types (`Decimal`). |
| **Do instead** | `parseUnits`/`formatUnits` from viem, `bigint` arithmetic, and a `mulDiv` helper that rounds down explicitly. Send amounts over the API as **decimal strings**. |
| **Exception** | The log-rate graph weights used only to *rank candidates* (ADR-012). Mark the line with `// float-ok: <reason>`. There is **no** exception under `packages/engine/src/profit`: there the check rejects any `Number`/`Math`/`parseFloat`, even with `float-ok`. |

## Rule 2 — Spot price never decides profitability

| | |
|---|---|
| **Rule** | An opportunity's net profit comes from an exact simulation of the swaps against real pool state (reserves or ticks), at a pinned block. It is simulated again with `eth_call` right before execution. |
| **Why** | Spot (marginal) price ignores price impact, fees and liquidity depth. A large "spread" can be a loss at any real trade size. |
| **Enforced by** | The engine API: `ProfitCalculator` only accepts `SimulatedRoute` objects. Fork tests compare engine output with on-chain results. |
| **Do instead** | Spot price is for display only (`spotPrice()` in the adapter). |

## Rule 3 — Estimated ≠ Simulated ≠ Realized

| | |
|---|---|
| **Rule** | Every profit figure carries a `resultKind`: `ESTIMATED` (off-chain math), `SIMULATED` (`eth_call`), `REALIZED` (from a mined receipt) or `DEMO` (fabricated for demo mode). |
| **Why** | Showing an estimate as a result misleads users. The prompt forbids presenting estimated profit as guaranteed. |
| **Enforced by** | A `ResultKind` enum in `packages/shared`, a required DB column, a badge component in the UI, and a review check. |
| **Do instead** | Separate columns or fields per kind. Never overwrite an estimate with a realized value; store both. |

## Rule 4 — No secrets in code

| | |
|---|---|
| **Rule** | RPC URLs, API keys, private keys and deployment addresses come from env, secret stores or the per-network config. Nothing is hardcoded in source. |
| **Why** | Leaked keys mean drained funds and abused RPC quotas. Hardcoded addresses break multi-network support. |
| **Enforced by** | `.gitignore` (`.env*`), `check-golden-rules.sh` (private-key and RPC-key patterns), gitleaks in CI (Phase 1), and Zod env validation at boot. |
| **Do instead** | Add the variable to `.env.example`. Put addresses in `packages/config/networks/<chainId>.json`. |

## Rule 5 — Contracts revert atomically

| | |
|---|---|
| **Rule** | The executor reverts the **whole** transaction when per-hop min-out, global min-profit, deadline, limits or flash-loan repayment fail. It never ends a transaction with a partial state. |
| **Why** | Atomic execution is the safety property that makes on-chain arbitrage viable: it either profits or it does not happen (the gas is still spent). |
| **Enforced by** | Unit tests for every revert path, plus a Foundry invariant: the start-token balance after a call is never below the balance before it plus `minProfit`. |
| **Do instead** | Use custom errors and `require` checks at the end of `executeArb`. Don't use try/catch to swallow failures in swap paths. |

## Rule 6 — Non-custodial

| | |
|---|---|
| **Rule** | Never ask for, send or store a user's private key or seed phrase. Users sign their own transactions. Automated mode uses a platform operator key whose power is capped **on-chain** by limits the user sets and can revoke (ADR-010). |
| **Why** | Custody creates catastrophic risk and regulatory exposure. A connected wallet does not mean the user authorized unattended trading. |
| **Enforced by** | There is no API field or DB column for user keys (schema review). The backend returns *unsigned* transactions in manual mode. Code review. |
| **Do instead** | Use SIWE for login and wallet signatures for transactions. Use the operator role with on-chain limits for automation. |

---

## Rule 7 — No injection sinks (P7.5)

SQL goes through Prisma model queries or tagged `$queryRaw` templates, which send values as parameters.
`$queryRawUnsafe` / `$executeRawUnsafe` (a plain string) are allowed only in tests. No `eval`, `new Function`
or `dangerouslySetInnerHTML`. The server never fetches a URL a user supplied: custom RPC URLs live only in the
user's browser (no SSRF surface); operator RPCs come from `RPC_URLS_<chainId>`.

*Enforced by:* `scripts/check-golden-rules.sh` (rule 7).

### PR review quick check

- [ ] No `Number`/`parseFloat` on amounts (Rule 1)
- [ ] Profit comes from simulation, not spot price (Rule 2)
- [ ] Every profit value is labeled with its `resultKind` (Rule 3)
- [ ] No secrets or hardcoded addresses or URLs (Rule 4)
- [ ] Failure paths revert, with a test for each (Rule 5)
- [ ] No user key material is handled anywhere (Rule 6)
