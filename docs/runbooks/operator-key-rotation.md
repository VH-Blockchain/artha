# Runbook: operator key rotation

The platform operator key signs automated `executeArb` transactions on executors whose owners authorized it (ADR-010). It is a **hot key**. A compromise is bounded by the on-chain limits each owner set (`setOperator(operator, Limits)`: per start-token `maxTradeSize`, `dailyCap` and `expiry`), and the operator can never withdraw, change adapters or tokens, or unpause. Rotate it on a schedule (quarterly) and immediately on suspicion.

## Planned rotation

1. **Create the new key** in KMS (staging/production) or as a new anvil key (dev). Record its address; the key material never leaves KMS.
2. **Ask owners to authorize the new address.** The dashboard shows a banner, and users sign `setOperator(newOperator, sameLimits)` on their executor. Only the owner can do this (golden rule 6: we never hold user keys). Until a user re-authorizes, the execution worker refuses their jobs with `OPERATOR_NOT_AUTHORIZED`; nothing breaks silently.
3. **Deploy the worker** with `OPERATOR_KMS_KEY_ID` (or `OPERATOR_PRIVATE_KEY` in dev) pointing at the new key. The nonce manager keys nonces by address, so no migration is needed.
4. **Drain the old key:** wait until the tx tracker shows no `PENDING` transactions from the old address.
5. **Disable the old key** in KMS (schedule deletion after the audit retention period).

## Emergency (suspected compromise)

1. **Engage the global kill switch** (`POST /admin/kill-switch`, D11). The execution service stops submitting immediately.
2. **Disable the key in KMS.** Signing fails closed.
3. **Have the guardian multisig call `ExecutorFactory.guardianPause(executor)`** for active executors. This is an on-chain pause with no withdrawal power. Owners can also pause themselves or `revokeOperator()`.
4. **Review** transactions from the old address (`transactions.from`) since the suspected time; each is bounded by the owner's on-chain limits.
5. **Rotate** as above. Users must re-authorize. Release the kill switch only after the new key is live.

## Verification

- `pnpm --filter @arb/worker test:fork`: a job for an executor whose operator is a different address is refused (`OPERATOR_NOT_AUTHORIZED`), and the executor's own limits refuse oversize trades (`LimitExceeded`).
- The worker logs `operator signer ready` with the active address at boot.
