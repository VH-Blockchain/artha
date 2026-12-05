# ADR-005: Hardhat + Foundry side by side for contracts

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-TST-01, REQ-CON-08

## Context

The prompt requires Hardhat and lists Foundry as optional. Proving "never loses funds" (Rule 5) needs fuzzing and invariant testing. Deploy scripts and ABI export fit best in the TS toolchain.

## Decision

Keep one `contracts/` project with both:
- **Hardhat** (TS): compile, deploy scripts, ABI export, TS integration tests and gas reporter.
- **Foundry**: fuzz, invariant and fork tests (`test-foundry/`), `anvil` as the local fork node, and `forge coverage`.
Both use the same `src/`, the same solc version (pinned) and OpenZeppelin v5.

## Consequences

- **Positive:** Hardhat suits deployment; Foundry gives fast Solidity-native fuzzing.
- **Negative:** Two config files to keep in sync (remappings and solc version). CI checks that both build.
- **Follow-ups:** P1.11, P4.8–P4.13.
