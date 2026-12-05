# ADR-002: viem for chain access (backend + frontend), wagmi v2 in the frontend

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-WAL-01..03, REQ-DB-03, REQ-BE-05

## Context

The prompt allows ethers.js or viem. Money must be `bigint` end to end (Rule 1). We need multicall batching, typed ABIs, custom transports (for RPC failover) and wallet hooks.

## Decision

Use **viem** everywhere off-chain and **wagmi v2** (built on viem) with React Query in the frontend. ABIs are exported from Hardhat artifacts into `packages/contracts-sdk` as `as const` objects, so viem infers types.

## Alternatives considered

| Option | Why not chosen |
|---|---|
| ethers v6 | Also uses bigint, but weaker ABI type inference, and we'd still need wagmi (viem) in the FE, so two libraries |
| web3.js | Less typed, smaller ecosystem for this stack |

## Consequences

- **Positive:** Native bigint, `multicall`, `fallback` transport as the base for the RPC pool, and one library to learn.
- **Negative:** Some DEX SDKs are ethers-based. We port the math into `@arb/amm-math` instead of depending on them.
- **Follow-ups:** P2.1, P2.3, P6.4.
