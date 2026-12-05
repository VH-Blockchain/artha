# ADR-013: Private transaction submission where supported

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-SEC-03, REQ-SEC-08

## Context

Public-mempool arbitrage transactions get front-run, copied or sandwiched. The prompt requires evaluating private submission **without claiming it eliminates MEV**.

## Decision

- **Ethereum:** submit through a private relay/RPC (e.g. Flashbots Protect or MEV-Blocker), configured per network via `PRIVATE_RELAY_URL_<chainId>`.
- **L2s with a centralized sequencer** (Arbitrum, Base, Optimism): submit directly to the sequencer RPC. There is no public mempool in the usual sense, but ordering still depends on the sequencer.
- The **on-chain protections always apply regardless:** per-hop min-out, global min-profit, tight deadline (≤ 2 blocks), revert-on-failure.
- The `Transaction` row records `submittedVia = PUBLIC | PRIVATE` so outcomes can be compared.
- The UI and docs say *"reduces exposure to MEV; does not eliminate it."*

## Consequences

- **Positive:** Fewer sandwiches and copy-trades. Failed private bundles may not cost gas, depending on the relay.
- **Negative:** Relay availability and inclusion latency vary by provider. Fall back to public submission only if the strategy allows it.
- **Follow-ups:** P5.15, P7.4.
