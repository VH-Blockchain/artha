# ADR-010: Automated mode via per-user executor + operator role with on-chain limits

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-MOD-03, REQ-MOD-04, REQ-MOD-05, REQ-MOD-06, REQ-WAL-04, REQ-CON-05

## Context

Automated mode means the backend submits transactions while the user is away. The prompt says a connected wallet is **not** consent for unattended signing, and the platform must stay non-custodial. Limits enforced only in our DB would be worthless if the backend were compromised.

## Decision

1. The user deploys **their own `ArbExecutor`** through `ExecutorFactory`, signing the transaction themselves. **The user is the owner.**
2. The user calls `setOperator(platformOperator, Limits)`, where `Limits = { maxTradeSize per token, dailyCap, allowedTokens, allowedAdapters, expiry }`. These are **enforced in the contract** on every operator call.
3. Capital is either **deposited by the user into their own executor** (withdrawable only by the owner) or borrowed via flash loan. The operator can never withdraw funds. Profits accrue to the executor and owner.
4. The **platform operator key** signs these transactions. It is a platform key, never a user key, held in KMS/HSM (dev: an anvil key) with one key per environment.
5. The user can `pause()`, `revokeOperator()` or `withdraw()` at any time. A global guardian can pause, but has no withdrawal rights.
6. Off-chain limits (min profit, max gas, slippage, networks) are checked by `RiskManagementService` *in addition to* the on-chain limits.

## Alternatives considered

| Option | Why not chosen (for v1) |
|---|---|
| Store user keys / custodial wallets | Violates Rule 6; catastrophic risk |
| ERC-20 `approve` to a shared platform contract | One bug drains every user; limits are hard to scope per user |
| ERC-4337 session keys / EIP-7702 delegation | Promising, but tooling and wallet support vary. **Later** (revisit as a superseding ADR) |

## Consequences

- **Positive:** The worst case on operator-key compromise is bounded by limits the user chose, and it can never withdraw.
- **Negative:** Users pay gas to deploy an executor (minimal-proxy clones keep this cheap), and onboarding has extra steps.
- **Follow-ups:** P4.4, P4.6, P5.14, P5.15, P6.10; key-rotation runbook in P8.8.
