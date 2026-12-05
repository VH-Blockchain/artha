# ADR-011: Money representation — bigint / uint256 / NUMERIC

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-DB-03, REQ-PRF-05, Rule 1

## Decision

| Layer | Raw token amounts | USD / derived values | Rates / prices |
|---|---|---|---|
| Solidity | `uint256` | — | — |
| TypeScript | `bigint` (base units) | `bigint` scaled by 1e18 (`Usd18`) | `{num: bigint, den: bigint}` fractions |
| Postgres (Prisma) | `NUMERIC(78,0)` → `Decimal` | `NUMERIC(38,18)` | `NUMERIC(78,0)` pair or JSON fraction |
| API JSON | decimal **string** | decimal string | decimal strings |
| UI | `formatUnits` → string; `decimal.js` only for display rounding | same | same |

- All division goes through `mulDiv(a, b, d, rounding)` with **explicit rounding**: down for amounts we receive, up for amounts we owe (fees, repayments).
- `NUMERIC(78,0)` holds any `uint256` (max 78 digits).
- A custom JSON serializer renders `bigint` as a string. Never use `JSON.stringify` with bigint directly.

## Consequences

- **Positive:** Exact and auditable. The off-chain math matches on-chain to the wei.
- **Negative:** Charting needs a lossy conversion at the edge. Allowed only in `apps/web` chart adapters, marked `// float-ok`.
- **Follow-ups:** P1.3, P1.5, P2.7, P3.10.
