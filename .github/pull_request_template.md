## Task(s)

<!-- e.g. P3.4, P3.5 — and requirement IDs, e.g. REQ-ENG-02 -->

## What & why

## How it was tested

<!-- commands run, test names, fork block number if relevant -->

## Golden rules (docs/engineering-rules.md)

- [ ] 1. No floating point on amounts (`./scripts/check-golden-rules.sh` passes)
- [ ] 2. Profitability comes from exact simulation, never spot price
- [ ] 3. Profit values labeled ESTIMATED / SIMULATED / REALIZED / DEMO
- [ ] 4. No secrets, RPC URLs or hardcoded addresses; new env vars added to `.env.example`
- [ ] 5. Contract failure paths revert atomically (with tests)
- [ ] 6. No user private keys / seed phrases handled

## Checklist

- [ ] BUILD_PLAN.md boxes ticked
- [ ] Docs / OpenAPI updated if behavior changed
- [ ] New ADR added if an architecture decision changed
- [ ] Labels: 🔑 credentials / 📜 contracts / 🌐 external / 🧪 demo noted where relevant
