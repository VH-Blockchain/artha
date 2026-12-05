# ADR-008: Executor calls stateless adapter contracts (no delegatecall, no generic call)

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-CON-09, REQ-CON-10, REQ-CON-11, REQ-FL-01, REQ-SEC-07

## Context

The executor must support many DEXs and flash-loan providers, keep them modular, and **never** expose arbitrary external calls. Adapter bugs must not be able to corrupt executor state or drain funds.

## Decision

- Adapters are **separate, stateless contracts** that implement `IDexAdapter.swap(...)`. They are registered in an **allowlist** keyed by `uint8 adapterId`, and only the owner can change it.
- For each hop the executor **transfers the exact `amountIn`** to the adapter (or `forceApprove`s exactly and resets to 0). It then calls `adapter.swap(..., recipient = executor)` and measures the **actual balance delta**.
- No `delegatecall`. No `execute(target, data)`-style function anywhere.
- Adapters validate pools against their **immutable canonical factory** (CREATE2 address check) and authenticate DEX callbacks (e.g. `uniswapV3SwapCallback`).
- Flash-loan providers are separate modules behind `IFlashLoanProvider`. User-funded execution works without any of them.

## Alternatives considered

| Option | Why not chosen |
|---|---|
| `delegatecall` into adapters | Cheaper gas, but an adapter bug can overwrite executor storage or ownership |
| Routing through DEX routers | Extra approvals to routers; less control; routers differ per DEX |
| Generic multicall executor | Arbitrary-call risk; explicitly forbidden by the prompt |

## Consequences

- **Positive:** Small blast radius. Adapters can be audited and replaced independently.
- **Negative:** About 5–10k extra gas per hop for the extra transfer and call. Accepted for safety and revisited in P7.7.
- **Follow-ups:** P4.1–P4.5.
