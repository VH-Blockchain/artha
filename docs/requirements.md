# Requirements Traceability Matrix

Every requirement from the master prompt gets a stable ID. Each one is mapped to the task(s) in [BUILD_PLAN.md](../BUILD_PLAN.md) that deliver it and to how it will be **verified**.
Update the **Status** column as work lands. A phase's DoD is not met while any of its MVP requirements is not ✅.

**Status:** ⬜ not started · 🟨 in progress · ✅ done & verified · ⏭ Later (post-MVP)
**Scope:** MVP = first release · Later = after MVP
**Verify:** U unit test · F fork test · I integration test · E E2E test · R review/doc · S static analysis

> Source column = section of the master prompt (§2A = "Core Functional Requirements → A").

---

## DEX — Multi-DEX integration (§2A)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-DEX-01 | Modular adapter interface, so new DEXs need no engine changes | MVP | P2.5, P2.6 | U, R | ⬜ |
| REQ-DEX-02 | Uniswap V2 adapter | MVP | P2.9, P4.2 | U, F | ⬜ |
| REQ-DEX-03 | SushiSwap adapter (V2 math, own factory) | MVP | P2.9 | F | ⬜ |
| REQ-DEX-04 | Uniswap V3 adapter (concentrated liquidity) | MVP | P2.8, P2.10, P4.3 | U, F | ⬜ |
| REQ-DEX-05 | PancakeSwap, Curve and Balancer adapters | Later | — | F | ⏭ |
| REQ-DEX-06 | Each adapter: pool discovery and token-pair discovery | MVP | P2.9, P2.10, P2.13 | F | ⬜ |
| REQ-DEX-07 | Each adapter: liquidity retrieval and price calculation | MVP | P2.5, P2.14 | U, F | ⬜ |
| REQ-DEX-08 | Each adapter: swap quote, swap execution encoding, fee and pool-type identification | MVP | P2.5, P2.7–P2.10 | U, F | ⬜ |
| REQ-DEX-09 | No shared assumptions about router, pool structure, fee model or execution interface | MVP | ADR-007, ADR-008, P2.5 | R | ⬜ |

## OPP — Opportunity detection (§2B)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-OPP-01 | Simple 2-DEX arbitrage | MVP | P3.3 | U, F | ⬜ |
| REQ-OPP-02 | Triangular arbitrage (e.g. USDC→WETH→DAI→USDC) | MVP | P3.4 | U, F | ⬜ |
| REQ-OPP-03 | Multi-hop arbitrage with bounded depth | MVP | P3.4, P3.6 | U | ⬜ |
| REQ-OPP-04 | Continuous price monitoring and discrepancy detection | MVP | P2.14, P3.15 | I | ⬜ |
| REQ-OPP-05 | Trade-size estimation and swap simulation with expected outputs | MVP | P3.7, P3.8 | U, F | ⬜ |
| REQ-OPP-06 | Account for gas, DEX fees, slippage, price impact and flash-loan fees | MVP | P3.10 | U | ⬜ |
| REQ-OPP-07 | Filter unprofitable opportunities; rank by net profit and risk | MVP | P3.11, P3.13 | U | ⬜ |
| REQ-OPP-08 | Never use spot price alone; evaluate against real liquidity and swap mechanics | MVP | Rule 2, ADR-012, P3.7 | F, R | ⬜ |

## PRF — Profit calculation (§2C)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-PRF-01 | Net = Final Output − Initial Capital − Gas − DEX fees − Flash-loan fees − Other costs | MVP | P3.10 | U | ⬜ |
| REQ-PRF-02 | Report gross, net, %, gas (native + USD), min acceptable profit, slippage, price impact, route risk and timestamp | MVP | P3.10, P3.11 | U | ⬜ |
| REQ-PRF-03 | Show estimated and realized profit separately | MVP | Rule 3, P5.16, P6.2 | I, E | ⬜ |
| REQ-PRF-04 | Never present an estimate as guaranteed profit | MVP | Rule 3, P6.2 | R, E | ⬜ |
| REQ-PRF-05 | Every calculation is auditable (breakdown stored) | MVP | P3.10, §15 `breakdown` | R | ⬜ |

## CON — Smart contracts (§2D)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-CON-01 | Atomic multi-hop execution across multiple DEX adapters | MVP | P4.4 | U, F | ⬜ |
| REQ-CON-02 | Safe ERC-20 transfers and approvals (SafeERC20) | MVP | P4.4 | U, S | ⬜ |
| REQ-CON-03 | Min-output (per hop), min-profit and deadline validation | MVP | P4.4 | U | ⬜ |
| REQ-CON-04 | Reentrancy protection | MVP | P4.4, P4.10 | U | ⬜ |
| REQ-CON-05 | Access control (owner / operator / guardian) | MVP | P4.4, ADR-010 | U | ⬜ |
| REQ-CON-06 | Emergency pause and recovery of supported assets | MVP | P4.4 | U | ⬜ |
| REQ-CON-07 | Execution event logging | MVP | P4.4 | U | ⬜ |
| REQ-CON-08 | Whole transaction reverts on any unmet condition | MVP | Rule 5, P4.8, P4.9 | U, fuzz | ⬜ |
| REQ-CON-09 | Separate executor / adapters / flash-loan modules / access control / emergency controls | MVP | ADR-008, P4.1–P4.6 | R | ⬜ |
| REQ-CON-10 | No unrestricted arbitrary external-call functionality | MVP | ADR-008, P4.4 | S, R | ⬜ |
| REQ-CON-11 | No accidental unlimited approvals | MVP | P4.4, P6.9 | U, R | ⬜ |

## FL — Flash loans (§2E)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-FL-01 | Optional modular flash-loan module; user-funded mode must still work | MVP | P4.5, ADR-008 | U | ⬜ |
| REQ-FL-02 | Balancer V2 Vault provider | MVP | P4.5 | F | ⬜ |
| REQ-FL-03 | Aave V3 provider | MVP | P4.5 | F | ⬜ |
| REQ-FL-04 | Full flow: borrow → swaps → repay principal + fee → verify profit → distribute → revert on failure | MVP | P4.5 | U, F | ⬜ |
| REQ-FL-05 | Callback authentication (provider sender + initiator / in-flight flag) | MVP | P4.5, P4.10 | U | ⬜ |

## WAL — Wallet integration (§2F)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-WAL-01 | MetaMask, WalletConnect and other injected wallets | MVP | P6.4 | U, E | ⬜ |
| REQ-WAL-02 | Network detection and switching | MVP | P6.4 | U | ⬜ |
| REQ-WAL-03 | Token balances, tx signing, tx status and history | MVP | P6.4, P6.9, P6.11 | U, E | ⬜ |
| REQ-WAL-04 | Non-custodial; never request or store private keys or seed phrases | MVP | Rule 6, ADR-009, ADR-010 | S, R | ⬜ |
| REQ-WAL-05 | Explain whether a mode needs user capital, contract permissions or a flash loan | MVP | P6.9, P6.10, docs/ux/capital-modes.md | R, E | 🟨 spec + prototype done |

## MOD — Execution modes (§2G)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-MOD-01 | Manual mode (user initiates and signs) | MVP | P5.7, P6.9 | E | ⬜ |
| REQ-MOD-02 | Semi-automated mode (configured, then user authorizes when a match is found) | MVP | P5.9, P5.13, P6.10 | I | ⬜ |
| REQ-MOD-03 | Automated mode via backend execution service | MVP | P5.14, P5.15, ADR-010 | I, F | ⬜ |
| REQ-MOD-04 | Limits: max trade size, max gas, min net profit, max slippage, allowed tokens/DEXs/networks, daily limit | MVP | P5.14, P4.4 (on-chain subset) | U | ⬜ |
| REQ-MOD-05 | Emergency stop (strategy, user and global) | MVP | P5.14, P4.4 pause | U, E | ⬜ |
| REQ-MOD-06 | Explicit, secure authorization for unattended signing (a connected wallet ≠ consent) | MVP | ADR-010 | R, F | ⬜ |

## BE — Backend (§3)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-BE-01 | Modular services: auth, wallet, RPC, DEX, pool discovery, price, detection, routing, simulation, gas, execution, flash loan, risk, notification, analytics, admin | MVP | Phases 2, 3, 5 | R | ⬜ |
| REQ-BE-02 | Monitor chain events; keep token and pool metadata | MVP | P2.13, P2.14 | I | ⬜ |
| REQ-BE-03 | Track pending, failed and reverted txs and confirmations; record actual costs and realized profit | MVP | P5.16 | I | ⬜ |
| REQ-BE-04 | Publish opportunities in real time over WebSocket | MVP | P5.13 | I | ⬜ |
| REQ-BE-05 | Retry handling, RPC failover, rate limiting, structured logs and graceful recovery | MVP | P2.1, P2.2, P5.12, P5.17 | I | ⬜ |
| REQ-BE-06 | Separate workers where appropriate | MVP | ADR-004, P1.9 | R | ⬜ |

## ENG — Arbitrage engine (§4)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-ENG-01 | Token graph (nodes) with pools as directed edges | MVP | P3.1 | U | ⬜ |
| REQ-ENG-02 | Cycle detection and bounded path search; avoid exhaustive search | MVP | P3.4, P3.5 | U, perf | ⬜ |
| REQ-ENG-03 | Trade-amount optimization and route comparison | MVP | P3.8, P3.13 | U | ⬜ |
| REQ-ENG-04 | Remove routes with insufficient liquidity | MVP | P3.6 | U | ⬜ |
| REQ-ENG-05 | Configurable route depth and token allowlist | MVP | P3.6 | U | ⬜ |
| REQ-ENG-06 | Support constant-product and concentrated-liquidity AMMs | MVP | P2.7, P2.8 | U, F | ⬜ |

## FE — Frontend (§5)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-FE-01 | Overview page | MVP | P6.6 | U | ⬜ |
| REQ-FE-02 | Opportunities page (all listed columns; sort and filter) | MVP | P6.7 | U, E | ⬜ |
| REQ-FE-03 | Route Explorer (visual graph, hops, amounts, fees, risk) | MVP | P6.8 | U | ⬜ |
| REQ-FE-04 | Trading Terminal (simulate, execute, progress) | MVP | P6.9 | U, E | ⬜ |
| REQ-FE-05 | Strategy management | MVP | P6.10 | U | ⬜ |
| REQ-FE-06 | Transaction history | MVP | P6.11 | U | ⬜ |
| REQ-FE-07 | Analytics | MVP | P6.12 | U | ⬜ |
| REQ-FE-08 | Settings | MVP | P6.13 | U | ⬜ |
| REQ-FE-09 | Professional institutional-style UI (React, Vite, TS, Tailwind) | MVP | P6.1 | R | ⬜ |

## DB — Database (§6)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-DB-01 | All 19 models (BUILD_PLAN §15) | MVP | P1.5 | I | ⬜ |
| REQ-DB-02 | UUID PKs, FKs, unique constraints, indexes, timestamps, status enums | MVP | P1.5 | I, R | ⬜ |
| REQ-DB-03 | Decimal-safe money (`NUMERIC`); never JS floats | MVP | Rule 1, ADR-011 | S, R | ⬜ |
| REQ-DB-04 | Unique transaction hash (per network) | MVP | P1.5 | I | ⬜ |
| REQ-DB-05 | Historical price and opportunity tracking | MVP | P2.14, P3.15 | I | ⬜ |

## API — APIs (§7)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-API-01 | All listed REST endpoints (BUILD_PLAN §16) | MVP | P5.4–P5.10 | I | ⬜ |
| REQ-API-02 | Input validation, authentication and authorization | MVP | P5.1–P5.3, P5.12 | I | ⬜ |
| REQ-API-03 | Rate limiting, error handling and request tracing | MVP | P5.12 | I | ⬜ |
| REQ-API-04 | OpenAPI documentation | MVP | P1.8, ADR-003 | R | ⬜ |
| REQ-API-05 | WebSockets for opportunities, executions and strategy status | MVP | P5.13 | I | ⬜ |

## SEC — Security (§8)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-SEC-01 | On-chain protections (OZ libs, reentrancy, access, SafeERC20, slippage, min profit, FL repayment, deadlines, allowlists, pause, recovery) | MVP | Phase 4 | U, S | ⬜ |
| REQ-SEC-02 | Off-chain protections (RPC security, auth, rate limits, secrets management, audit logs, simulation) | MVP | Phase 5, Rule 4 | I, R | ⬜ |
| REQ-SEC-03 | Documented mitigations for sandwich, front-running and MEV extraction | MVP | P7.4, ADR-013 | R | ⬜ |
| REQ-SEC-04 | Malicious tokens and fake pools | MVP | P2.11, P2.12, P4.10 | U, F | ⬜ |
| REQ-SEC-05 | Liquidity and oracle manipulation; stale prices | MVP | P3.11, P3.12 | U | ⬜ |
| REQ-SEC-06 | RPC inconsistencies | MVP | P2.2 | U | ⬜ |
| REQ-SEC-07 | Unauthorized calls, approval exploits, replay | MVP | P4.4, P5.1 | U, I | ⬜ |
| REQ-SEC-08 | Evaluate private submission; never claim it eliminates MEV | MVP | ADR-013, P5.15 | R | ⬜ |
| REQ-SEC-09 | Off-chain price is never the sole basis for on-chain execution | MVP | Rule 2, P3.14 | R | ⬜ |

## TST — Testing (§9)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-TST-01 | Solidity: unit, integration, fork, flash-loan, reentrancy, access, slippage, profit and malicious-token tests | MVP | P4.8–P4.11 | — | ⬜ |
| REQ-TST-02 | Backend: API, DB, adapter, route, profit, RPC-failure, WS and worker-recovery tests | MVP | Phases 2, 3, 5 | — | ⬜ |
| REQ-TST-03 | Frontend: component, wallet, tx-state, dashboard, form and API-integration tests | MVP | Phase 6 | — | ⬜ |
| REQ-TST-04 | 11-step E2E scenario on a local fork with controlled liquidity | MVP | P7.1 | E | ⬜ |
| REQ-TST-05 | No fabricated profitable opportunities in production | MVP | ADR-015 (demo isolation), P1.7 | R | ⬜ |

## OPS — Deployment (§10)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-OPS-01 | Dockerfiles and Compose for web, api, worker, Postgres, Redis and RPC | MVP | P1.1, P8.1, P8.2 | I | ⬜ |
| REQ-OPS-02 | Env templates, migrations, seeds and health checks | MVP | P1.2, P1.6–P1.8 | I | ⬜ |
| REQ-OPS-03 | Logging and monitoring | MVP | P8.4, P8.5, ADR-014 | R | ⬜ |
| REQ-OPS-04 | GitHub Actions CI/CD | MVP | P1.12, P8.6 | — | ⬜ |
| REQ-OPS-05 | Separate dev / test / staging / prod environments | MVP | P8.3 | R | ⬜ |
| REQ-OPS-06 | No hardcoded RPC URLs, API keys, wallet secrets or private keys | MVP | Rule 4 | S | ⬜ |

## NET — Networks (§11)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-NET-01 | Configurable network registry (chain ID, RPCs, native token, adapters, FL providers, gas config, token registry, deployments) | MVP | P1.4 | U | ⬜ |
| REQ-NET-02 | Ethereum, Polygon, Arbitrum, Optimism, Base and BSC entries (DEX lists filled once verified) | MVP (Eth + 1 L2) / Later (rest) | P1.4, ADR-006 | U | ⬜ |
| REQ-NET-03 | Never assume a DEX or FL provider exists on every chain | MVP | P1.4 | U, R | ⬜ |
| REQ-NET-04 | Cross-chain arbitrage out of scope for v1 | MVP | — | R | ✅ (scoped out) |

## DLV — Deliverables & constraints (§12, §14)

| ID | Requirement | Scope | Tasks | Verify | Status |
|---|---|---|---|---|---|
| REQ-DLV-01 | Architecture docs and diagrams | MVP | P0.7 | R | ✅ |
| REQ-DLV-02 | Setup, deployment, security and API docs | MVP | P8.8, P7.2 | R | ⬜ |
| REQ-DLV-03 | Example arbitrage strategy | MVP | P8.8 | R | ⬜ |
| REQ-DLV-04 | Demo mode with clearly labeled simulated opportunities | MVP | P1.7, P6.2, ADR-015 | E | ⬜ |
| REQ-DLV-05 | TypeScript everywhere outside Solidity | MVP | ADR-001 | R | ⬜ |
| REQ-DLV-06 | Clear separation of simulated, estimated and actual results | MVP | Rule 3 | R, E | ⬜ |
| REQ-DLV-07 | Functional MVP before advanced features | MVP | CONTRIBUTING §3 | R | ⬜ |

---

## Coverage summary

| Area | MVP reqs | Later |
|---|---|---|
| DEX | 8 | 1 |
| OPP / PRF | 13 | 0 |
| CON / FL | 16 | 0 |
| WAL / MOD | 11 | 0 |
| BE / ENG | 12 | 0 |
| FE / DB / API | 19 | 0 |
| SEC / TST | 14 | 0 |
| OPS / NET / DLV | 17 | 0 |
| **Total** | **110** | **1** |
