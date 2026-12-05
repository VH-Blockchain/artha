# UX Spec — Explaining Execution Capital Modes

> Implements [BUILD_PLAN.md §3.4](../../BUILD_PLAN.md#34-execution-capital-modes-explain-these-in-ui) and [architecture.md §3.4](../architecture.md#34-capital-modes).
> Requirements: **REQ-WAL-05** (explain capital, permissions and flash-loan needs), REQ-CON-11 (no accidental unlimited approvals), REQ-PRF-04 (never imply guaranteed profit), REQ-MOD-06 (explicit authorization).
> Built in Phase 6: **P6.9** (Trading Terminal) and **P6.10** (Strategy wizard). Clickable prototype: [prototypes/capital-modes.html](prototypes/capital-modes.html).

---

## 1. The problem this solves

Before signing anything, a user must be able to answer five questions:

1. **Whose money is used?** My wallet, my executor contract, or a borrowed flash loan?
2. **What am I granting?** A token approval? An operator role? Nothing?
3. **Who signs?** Me on every trade, or the platform within my limits?
4. **What's the worst case?** If the trade fails, what do I lose?
5. **How do I stop it?** Especially for automated mode.

Every screen that leads to a signature answers all five in plain language **before** the wallet pops up.

---

## 2. Two separate choices

The UI presents capital as two independent questions rather than one long list of combined modes:

| Question | Options | Enum |
|---|---|---|
| **Who triggers trades?** | Manual · Semi-automated · Automated | `ExecutionMode = MANUAL \| SEMI_AUTO \| AUTOMATED` |
| **Where does the capital come from?** | My wallet · My executor balance · Flash loan (Balancer / Aave) | `FundingMode = USER \| INTERNAL \| FLASH_BALANCER \| FLASH_AAVE` |

### Valid combinations

| Funding ↓ / Execution → | Manual | Semi-auto | Automated |
|---|---|---|---|
| **My wallet** (`USER`) | ✅ | ✅ | ❌ *the platform can never pull from your wallet* |
| **My executor balance** (`INTERNAL`) | ✅ | ✅ | ✅ |
| **Flash loan** (`FLASH_*`) | ✅ if available | ✅ if available | ✅ if available |

Invalid combinations are **shown disabled with the reason**, not hidden. That way the user learns *why* (e.g. "Automated mode can't use your wallet directly. Deposit to your executor or use a flash loan.").

---

## 3. Mode cards — canonical copy

Each funding option is a card. The copy below is the source of truth; Phase 6 moves it into `packages/shared/src/capital-modes.ts` so the API and UI share it.

### 3.1 My wallet (`USER`)

| Field | Copy |
|---|---|
| Title | **Use my wallet** |
| One-liner | Your tokens are used for this trade and returned in the same transaction, together with any profit. |
| You provide | `{amountIn} {token}` from your wallet |
| You approve | A one-time approval of **exactly** `{amountIn} {token}` to your executor contract |
| You sign | Every trade |
| If it fails | The whole transaction reverts and your tokens stay in your wallet. **You still pay the gas** (≈ `{gasCost}`). |
| Fees | Network gas + DEX fees (already included in the estimate) |
| Best for | Small trades, users who hold the start token |

### 3.2 My executor balance (`INTERNAL`)

| Field | Copy |
|---|---|
| Title | **Use my executor balance** |
| One-liner | Uses tokens you've deposited into **your own** executor contract. Only you can withdraw them. |
| You provide | Funds previously deposited (balance: `{executorBalance} {token}`) |
| You approve | Nothing for this trade (you approved the deposit earlier) |
| You sign | Every trade (Manual / Semi-auto), or nobody (Automated: the platform operator signs within your limits) |
| If it fails | Reverts, and the funds stay in your executor. Gas is paid by whoever signed. |
| Fees | Network gas + DEX fees |
| Best for | Frequent trading, automated strategies |

### 3.3 Flash loan (`FLASH_BALANCER` / `FLASH_AAVE`)

| Field | Copy |
|---|---|
| Title | **Borrow with a flash loan** (`{provider}`) |
| One-liner | Borrows `{amountIn} {token}` and repays it **in the same transaction**. If repayment isn't possible, nothing happens. |
| You provide | No capital, only gas |
| You approve | Nothing |
| You sign | Every trade (Manual / Semi-auto), or the operator (Automated) |
| If it fails | Reverts, and you owe nothing to the lender. **Whoever signs pays the gas:** you in Manual / Semi-auto, the platform operator in Automated. |
| Fees | Flash-loan fee: `{flashFee}` (**read from the provider contract**, never hardcoded) + gas + DEX fees |
| Best for | Trades larger than your balance |
| Extra note | Higher gas than wallet-funded (≈ +`{flashGasOverhead}`), so smaller opportunities may not cover it. |

### 3.4 Execution-mode descriptions

| Mode | Copy |
|---|---|
| **Manual** | You pick an opportunity and sign the transaction yourself. Nothing happens without your signature. |
| **Semi-automated** | The platform watches for trades that match your rules and sends you a proposal. You still review and sign each one. |
| **Automated** | The platform submits trades for you, but only from your own executor and **only within limits enforced by the smart contract**. The platform can never withdraw your funds. You can pause or revoke at any time. |

---

## 4. Where the explanation appears

| Surface | Component | What's shown |
|---|---|---|
| Trading Terminal (P6.9) | `FundingModeSelector` | Mode cards (§3), with disabled states and reasons |
| Trading Terminal | `SignReviewPanel` | "What you're about to sign" (§5), right before the wallet prompt |
| Opportunity detail / row | `FundingBadge` | Compact icon + label: 👛 Wallet · 🏦 Executor · ⚡ Flash loan |
| Strategy wizard (P6.10) | `AuthorizationStep` | Operator permissions, limits, revocation (§6), with mandatory acknowledgements |
| Settings → Executor | `ExecutorPanel` | Balance, operator status, limits, Pause / Revoke / Withdraw buttons |
| Any card | `WhichModeHelp` | A "Which should I use?" comparison modal (the architecture.md §3.4 table) |

---

## 5. "What you're about to sign" panel

Shown after **Simulate** succeeds and before **Execute** opens the wallet. Every value comes from the SIMULATED result, never from the original ESTIMATED one.

```
┌ What you're about to sign ─────────────────────────────────────────┐
│ Step 1 of 2 · Approve exactly 10,000.00 USDC for your executor      │  (only if allowance < amountIn)
│ Step 2 of 2 · Execute arbitrage                                     │
│                                                                     │
│ Route        USDC → WETH (Uniswap V3) → USDC (SushiSwap)            │
│ Capital      10,000.00 USDC from your wallet, returned in this tx    │
│ Simulated    +12.40 USDC net   [SIMULATED · block 21,345,678]       │
│ Minimum      the contract reverts unless profit ≥ 8.00 USDC         │
│ Deadline     reverts if not mined within 2 blocks                   │
│ Worst case   transaction reverts, you pay gas ≈ 0.0009 ETH ($3.10)  │
│                                                                     │
│ ⚠ Profit is not guaranteed. Prices can move before your transaction│
│   is mined. Private submission reduces, but does not eliminate,    │
│   front-running risk.                                               │
│                                                    [Cancel] [Sign] │
└─────────────────────────────────────────────────────────────────────┘
```

Rules:
- **Minimum profit and worst case are always visible.** They are the user's real protection.
- The profit label carries its `resultKind` badge (Rule 3). A simulation older than `maxAgeBlocks` disables **Sign** and shows "Re-simulate".
- Demo opportunities (🧪) can open this panel, but **Sign** is replaced by "Demo only: execution disabled" unless the chain is a local fork (ADR-015).

### Approval rules (REQ-CON-11)

| Rule | Behavior |
|---|---|
| Default | Approve **exactly** `amountIn`. The approval step is skipped if the allowance is already enough. |
| Unlimited approval | Hidden under *Advanced*. Requires a toggle plus a confirmation dialog: "Any bug or compromise in the approved contract could drain this token from your wallet. Approve exactly instead?" |
| Display | Always show the spender name + address + an explorer link, never just "Approve". |
| Revoke | Settings → Executor lists current allowances, each with a **Revoke** button. |

---

## 6. Automated mode authorization step

The strategy wizard's last step. **Start** stays disabled until every box is ticked and both on-chain transactions are confirmed.

**Section A — What you're granting**

| You grant | To | It can | It can **never** |
|---|---|---|---|
| Operator role on **your** executor `0xAbc…123` | Platform operator `0xDef…456` | Call `executeArb` within the limits below | Withdraw funds, change limits, change owner, call anything else |

**Section B — Limits written on-chain** (editable before signing; shown again read-only afterward)

| Limit | Value | Enforced by |
|---|---|---|
| Max trade size | 5,000 USDC | smart contract |
| Daily cap | 50,000 USDC | smart contract |
| Allowed tokens | USDC, WETH, DAI | smart contract |
| Allowed DEXs | Uniswap V2, SushiSwap, Uniswap V3 | smart contract |
| Expires | in 30 days | smart contract |
| Min net profit | $5 | platform + contract (`minProfit` per trade) |
| Max gas price | 30 gwei | platform |

**Section C — Required acknowledgements**
- [ ] I understand profits are **estimates** and trades may fail or lose money on gas.
- [ ] I understand the platform can submit trades **only within the limits above**, and can never withdraw my funds.
- [ ] I know how to stop it: **Pause** (instant, on-chain) or **Revoke operator** in Settings → Executor.

**Section D — Signatures** (progress stepper)
1. Create your executor (one-time) → 2. Set operator + limits → 3. (Optional) Deposit funds → 4. Start strategy

---

## 7. Availability and disabled reasons

The API returns availability per opportunity, so the UI never guesses. This was added to the simulate response (BUILD_PLAN §16).

```jsonc
"fundingOptions": [
  { "mode": "USER",           "available": true },
  { "mode": "INTERNAL",       "available": false, "reason": "NO_EXECUTOR" },
  { "mode": "FLASH_BALANCER", "available": true,  "fee": "0", "feeSource": "onchain", "gasOverhead": "62000" },
  { "mode": "FLASH_AAVE",     "available": false, "reason": "PROVIDER_NOT_ON_NETWORK" }
]
```

| `reason` code | UI message |
|---|---|
| `NO_EXECUTOR` | You don't have an executor on this network yet. **Create one** (one-time). |
| `INSUFFICIENT_BALANCE` | Not enough `{token}` (have `{x}`, need `{y}`). |
| `INSUFFICIENT_EXECUTOR_BALANCE` | Executor holds `{x} {token}`. **Deposit** or choose another option. |
| `PROVIDER_NOT_ON_NETWORK` | `{provider}` flash loans aren't configured on `{network}`. |
| `TOKEN_NOT_SUPPORTED_BY_PROVIDER` | `{provider}` can't lend `{token}`. |
| `PROVIDER_LIQUIDITY_TOO_LOW` | `{provider}` can lend at most `{max} {token}` right now. |
| `UNPROFITABLE_WITH_FEES` | With flash-loan fee and extra gas this trade is estimated at `{net}`, below your minimum. |
| `MODE_NOT_ALLOWED` | Automated strategies can't use your wallet directly. |
| `WRONG_NETWORK` | Switch your wallet to `{network}`. |

---

## 8. Copy rules (apply to all text)

| Do | Don't |
|---|---|
| "Estimated net profit", "Simulated", "Realized" | "Profit", "You will earn", "Guaranteed", "Risk-free" |
| "Reverts, and you pay gas" | "No risk if it fails" |
| "Reduces front-running risk" | "MEV-protected", "Front-running proof" |
| "Your executor", "only you can withdraw" | "Our vault", "deposit to the platform" |
| Show amounts with token symbol + USD estimate | Show USD only (hides token risk) |
| Exact numbers from bigint → `formatUnits` | Rounded floats |

Accessibility: never use color alone. Every status badge has an icon and text, and every disabled card has a text reason that screen readers announce (`aria-describedby`).

---

## 9. Open decisions (needed before Phase 4)

| # | Question | Options | Recommendation |
|---|---|---|---|
| OD-1 | **Manual users: per-user executor or a shared executor?** The diagrams assume a per-user executor, which means a one-time setup transaction even for one manual trade. | (a) per-user executor for everyone; (b) a shared stateless executor for manual `USER`/`FLASH` modes that sends profit to `msg.sender` in the same tx, with a per-user executor only for `INTERNAL`/automated | **(b)**. No onboarding transaction for manual users, and since nothing is held between transactions there's nothing to drain. Needs an ADR before P4.4. |
| OD-2 | **Platform fee policy.** The prompt says "transfer profit according to configured ownership and fee policy". It isn't defined yet. | none / % of realized profit / subscription | Decide commercially. The UI must show the fee in §3 cards and §5 once decided. |
| OD-3 | **Who pays gas in automated mode?** The operator pays gas, which is a cost to the platform. | absorb / reimburse from profit on-chain / include in the fee | Tied to OD-2. |

---

## 10. Acceptance criteria (for P6.9 / P6.10)

- [ ] Every funding option shows all §3 fields; unavailable options show a §7 reason.
- [ ] Automated + My wallet can't be selected, and the reason is shown.
- [ ] The sign-review panel appears before every wallet prompt and shows minimum profit, deadline and worst case.
- [ ] The default approval is exact; unlimited approval needs the advanced toggle plus a confirmation.
- [ ] Automated start is impossible until all acknowledgements are ticked and the on-chain setup is confirmed.
- [ ] No banned words from §8 (enforced by a unit test that scans the copy constants).
- [ ] Component tests cover every `reason` code and every valid or invalid combination.
