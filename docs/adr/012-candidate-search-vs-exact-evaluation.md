# ADR-012: Two-stage evaluation — fast candidate search, then exact simulation

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-OPP-05, REQ-OPP-08, REQ-ENG-02, REQ-ENG-03, Rule 2

## Context

Exact bigint simulation of every possible cycle at every block is too slow once there are thousands of pools. Logarithmic graph weights make cycle search cheap, but they are floats and use marginal (spot) rates.

## Decision

| Stage | Purpose | Arithmetic | Output |
|---|---|---|---|
| 1. Candidate search | Find cycles whose marginal product of rates is > 1 (bounded DFS / negative-cycle detection on `-ln(rate)`) | float (**ranking only**, `// float-ok`) | list of candidate routes |
| 2. Exact simulation + sizing | Simulate each candidate with exact AMM math at the pinned block; optimize `amountIn` | bigint | `ESTIMATED` opportunity + full breakdown |
| 3. On-chain simulation | `eth_call` of the real executor calldata at the latest block, run on demand and before every execution | EVM | `SIMULATED` result + gas |

Float values from stage 1 are **never** persisted, returned by the API or used in any profit field.

## Consequences

- **Positive:** Fast enough for per-block evaluation. All reported numbers are exact.
- **Negative:** Stage 1 can miss marginal cycles that would only be profitable at tiny sizes. Acceptable, since gas makes those unprofitable anyway.
- **Follow-ups:** P3.2–P3.8, P3.14.
