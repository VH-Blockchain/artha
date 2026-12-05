# ADR-007: Start with Uniswap V2 + SushiSwap, then Uniswap V3

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-DEX-02..05, REQ-ENG-06, REQ-DLV-07

## Context

Phase 2 asks for "two DEXs on one network". The engine must eventually support constant-product **and** concentrated-liquidity math.

## Decision

1. **Uniswap V2 + SushiSwap V2.** Same constant-product math, different factories, so we get a working end-to-end loop with the simplest exact math.
2. **Uniswap V3** next, which adds tick math and validates the adapter abstraction against a different pool model.
3. Curve, Balancer and PancakeSwap are **Later** (REQ-DEX-05). Each gets its own adapter, with no shared assumptions.

## Consequences

- **Positive:** The first profitable fork E2E arrives early. V2 math is easy to verify exactly.
- **Negative:** V2/Sushi-only opportunities are rare on mainnet. Acceptable for MVP and demo.
- **Follow-ups:** P2.7–P2.10, P4.2, P4.3.
