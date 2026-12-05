# ADR-015: Demo mode is isolated and always labeled

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-DLV-04, REQ-TST-05, REQ-PRF-04, Rule 3

## Context

This project will be demoed to the sales team. Real profitable opportunities are rare, so a demo needs simulated ones. But the prompt forbids fabricated opportunities in production and requires them to be clearly labeled.

## Decision

- `DEMO_MODE=true` is **allowed only when `APP_ENV` is `development` or `staging`**. Env validation refuses to boot `production` with demo mode on.
- Demo opportunities are inserted only by `pnpm seed:demo`, with `isDemo = true` and `resultKind = DEMO`.
- The execution service **refuses** any opportunity with `isDemo = true`, except against a local fork (chainId 31337).
- The UI shows a persistent "DEMO — simulated data" banner and a 🧪 badge on every demo row.
- The preferred demo uses **real execution on a local anvil fork** with manufactured liquidity. Those results are genuinely SIMULATED or REALIZED on the fork and are still labeled "fork".

## Consequences

- **Positive:** A convincing demo with no risk of misleading anyone about real profit.
- **Negative:** Extra checks in env validation and the execution path.
- **Follow-ups:** P1.2, P1.7, P5.15, P6.2.
