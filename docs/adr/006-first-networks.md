# ADR-006: Ethereum mainnet fork for dev/test; one L2 as first live target; Sepolia testnets

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-NET-01..04, REQ-TST-04

## Context

Six networks are in scope, but correctness comes first (§14). Realistic tests need deep real liquidity. Real execution needs cheap gas.

## Decision

1. **Development and CI:** a local **anvil fork of Ethereum mainnet pinned to a block number** (deterministic). Discrepancies are manufactured by impersonating whales (controlled-liquidity scenarios).
2. **First live target:** **Arbitrum or Base** (choose in Phase 8 based on DEX/flash-loan availability, verified from official docs).
3. **Staging:** Sepolia / Base Sepolia / Arbitrum Sepolia, with our own seeded pools, since testnet liquidity is thin.
4. Polygon, Optimism and BSC get registry entries with empty `dexes` until their addresses are verified.

## Consequences

- **Positive:** Deterministic tests with real protocol bytecode.
- **Negative:** Needs an archive RPC 🔑. Fork tests are slower, so they run in a separate CI job.
- **Follow-ups:** P1.1, P1.4, P8.7.
