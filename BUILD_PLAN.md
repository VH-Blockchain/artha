# EVM Multi-DEX Arbitrage Platform — Step-by-Step Build Plan

> Working build plan derived from the "Master Development Prompt". Work top to bottom.
> Every phase has: **Goal → Steps (checkboxes) → Tests → Commands → Definition of Done (DoD) → Known limitations**.
> Don't start a phase until the previous phase's DoD is fully checked.

---

## Table of Contents

0. [How to Use This Plan](#0-how-to-use-this-plan)
1. [Requirements Digest](#1-requirements-digest)
2. [Key Architecture Decisions](#2-key-architecture-decisions)
3. [System Architecture & Diagrams](#3-system-architecture--diagrams)
4. [Repository Structure](#4-repository-structure)
5. [Prerequisites & Local Environment](#5-prerequisites--local-environment)
6. [Phase 0 — Kickoff & Conventions](#phase-0--kickoff--conventions-day-1)
7. [Phase 1 — Architecture & Foundation](#phase-1--architecture--foundation)
8. [Phase 2 — DEX Integration](#phase-2--dex-integration)
9. [Phase 3 — Arbitrage Engine](#phase-3--arbitrage-engine)
10. [Phase 4 — Smart Contracts](#phase-4--smart-contracts)
11. [Phase 5 — Backend API, Workers & Execution](#phase-5--backend-api-workers--execution)
12. [Phase 6 — Frontend Dashboard](#phase-6--frontend-dashboard)
13. [Phase 7 — Security, Testing & Hardening](#phase-7--security-testing--hardening)
14. [Phase 8 — Deployment & Operations](#phase-8--deployment--operations)
15. [Database Schema Reference](#15-database-schema-reference)
16. [API & WebSocket Reference](#16-api--websocket-reference)
17. [Testing Matrix](#17-testing-matrix)
18. [Security Checklist](#18-security-checklist)
19. [Milestones & Timeline](#19-milestones--timeline)
20. [Risk Register & Known Limitations](#20-risk-register--known-limitations)

---

## 0. How to Use This Plan

> ✅ **Done** — put into practice in [CONTRIBUTING.md](CONTRIBUTING.md) (branches, commits, labels, PR DoD), [docs/engineering-rules.md](docs/engineering-rules.md) (golden rules + enforcement), `scripts/check-golden-rules.sh` (automated check for rules 1, 4, 6) and `.github/` PR/issue templates.

- **All work is committed directly to `main`** (no phase branches). Run `pnpm verify` before each push; a phase is done when its DoD is ticked.
- Each checkbox `[ ]` is roughly one commit or one small PR.
- Task IDs (e.g. `P3.4`) are used in commit messages and issue titles: `feat(engine): P3.4 trade-size optimizer`.
- "**MVP scope**" items are mandatory. "**Later**" items are post-MVP and can be skipped on the first pass.
- Labels used throughout:
  - 🔑 needs API credentials / RPC key
  - 📜 needs deployed contracts
  - 🌐 needs external provider access
  - 🧪 demo/simulated data (must be visibly labeled in the UI)

### Golden rules (apply to every phase)

1. **No floating point for money.** Token amounts are `bigint` (raw units) in TS, `uint256` in Solidity, `NUMERIC(78,0)` in Postgres. USD values use `NUMERIC(38,18)` + `decimal.js` only at the display/reporting edge.
2. **Spot price never decides profitability.** Every opportunity is re-simulated against real pool state (reserves / ticks) before it is shown as "estimated net profit", and again via `eth_call` before execution.
3. **Estimated ≠ Simulated ≠ Realized.** Three different columns, three different labels, everywhere (DB, API, UI).
4. **No secrets in code.** RPC URLs, keys and addresses come from env / config files per network.
5. **Contracts revert atomically** if min-out, min-profit, deadline or flash-loan repayment fails.
6. **Non-custodial.** Never ask for, transmit or store a user's private key or seed phrase.

---

## 1. Requirements Digest

Condensed checklist of everything the master prompt asks for — use it to verify nothing is missed.

> ✅ **Done** — expanded into [docs/requirements.md](docs/requirements.md): **111 requirement IDs** (110 MVP, 1 Later), each traced to plan tasks and a verification method, with a status column.

| Area | Must have |
|---|---|
| DEX adapters | Pluggable; pool discovery, pair discovery, liquidity, price, quote, swap calldata, fee, pool type. Start: Uniswap V2 + SushiSwap (V2 math), then Uniswap V3. Later: Curve, Balancer, PancakeSwap. |
| Opportunity types | Simple (2-pool), triangular (3-hop cycle), multi-hop (bounded depth). |
| Profit engine | Gross, net, %, gas (native + USD), DEX fees, flash-loan fees, slippage, price impact, risk score, timestamp. `Net = Out − In − Gas − DEX fees − FL fees − Other`. |
| Contracts | Executor + adapters + flash-loan modules + access control + pause + rescue + events; min-out, min-profit, deadline, reentrancy guard; no arbitrary external call; bounded approvals. |
| Flash loans | Optional module: Balancer V2 Vault (0% fee) and Aave V3 (premium fee). User-funded mode must also work. |
| Wallets | MetaMask, WalletConnect, injected; network detect/switch; balances; tx signing & status; history. Non-custodial. |
| Execution modes | Manual, Semi-automated, Automated (with max trade size, max gas, min profit, max slippage, token/DEX/network allowlists, daily limit, emergency stop). |
| Backend | Auth, wallet, RPC (failover), DEX, pool discovery, price monitor, detection, route optimizer, simulation, gas, execution, flash loan, risk, notification, analytics, admin. Retries, rate limit, structured logs. |
| Engine | Token graph, cycle detection, bounded path search, trade-size optimization, liquidity filter, simulation, ranking; CP + concentrated liquidity. |
| Frontend | 8 pages: Overview, Opportunities, Route Explorer, Trading Terminal, Strategies, Tx History, Analytics, Settings. |
| DB | 19 models (see §15), UUIDs, FKs, unique tx hash, indexes, enums, NUMERIC money. |
| API | REST v1 (see §16), WebSockets, validation, auth, rate limit, tracing, OpenAPI. |
| Security | See §18 (MEV, malicious tokens, fake pools, stale prices, RPC inconsistency, approvals…). |
| Testing | Solidity unit/integration/fork/flash-loan/reentrancy/access/slippage/profit/malicious-token; backend; frontend; E2E 11-step scenario. |
| DevOps | Dockerfiles, Compose, env templates, migrations, seeds, health checks, logs, monitoring, GitHub Actions, dev/test/staging/prod. |
| Networks | Registry for Ethereum, Polygon, Arbitrum, Optimism, Base, BSC. No cross-chain atomic execution. |
| Deliverables | Docs, diagrams, contracts, scripts, tests, FE, BE, engine, adapters, schema, migrations, API docs, setup/deploy/security docs, example strategy, **clearly labeled demo mode**. |

---

## 2. Key Architecture Decisions

> ✅ **Done** — recorded as ADR-001 … ADR-015 in [docs/adr/](docs/adr/README.md) (status: Accepted). Change a decision only by writing a superseding ADR.

Summary:

| # | Decision | Choice | Why |
|---|---|---|---|
| ADR-001 | Monorepo tool | **pnpm workspaces + Turborepo** | Shared types between FE/BE/engine; cached builds. |
| ADR-002 | Chain library | **viem** (BE + FE), **wagmi v2** in FE | Native `bigint`, typed ABIs, multicall, good perf. |
| ADR-003 | HTTP framework | **Fastify** + `@fastify/websocket` + Zod type provider | Fast, schema-first, auto OpenAPI via `@fastify/swagger`. |
| ADR-004 | Queue / jobs | **BullMQ** on Redis | Retries, delayed jobs, worker separation. |
| ADR-005 | Contracts toolchain | **Hardhat** (deploy, TS tests) + **Foundry** (fuzz/invariant/fork tests) | Prompt asks for Hardhat; Foundry is best for fuzzing. |
| ADR-006 | First network | **Ethereum mainnet fork** (local Anvil/Hardhat fork) for dev/test; **Arbitrum or Base** as first real target; **Sepolia** for testnet deploy | Deepest liquidity for realistic fork tests; L2s have cheap gas for real execution. |
| ADR-007 | First DEXs | Uniswap V2 + SushiSwap V2 (same math, different factories) → then Uniswap V3 | Get end-to-end working with simplest math first. |
| ADR-008 | Adapter call model | Executor `call`s **stateless adapter contracts** (no `delegatecall`); executor transfers exact `amountIn` to adapter, adapter returns output to executor | Adapter bug cannot corrupt executor storage. |
| ADR-009 | Backend auth | **SIWE (EIP-4361)** → short-lived JWT + refresh; API keys (hashed) for programmatic access | Wallet-native login, no passwords. |
| ADR-010 | Automated-mode authorization | **Per-user executor contract** (deployed via factory, owned by user) that grants a platform **operator role** with **on-chain limits** (max trade size, allowed tokens/adapters, daily cap, expiry). Operator key held in KMS/secret manager. User can revoke/pause anytime. | Unattended execution without ever holding user keys; limits enforced on-chain, not just in the DB. *Later:* ERC-4337 session keys / EIP-7702. |
| ADR-011 | Money types | `bigint` / `uint256` / `NUMERIC(78,0)`; USD `NUMERIC(38,18)`; `decimal.js` only for formatting | Prompt requirement. |
| ADR-012 | Candidate search vs. exact evaluation | Cheap log-rate graph search (float allowed **only to rank candidates**) → exact `bigint` AMM simulation → `eth_call` simulation | Fast + auditable. Floats never reach a profit number. |
| ADR-013 | Private submission | Flashbots Protect / MEV-Blocker on Ethereum; sequencer RPC on L2s | Reduces (does **not** eliminate) sandwich/front-run risk. |
| ADR-014 | Logging/metrics | **pino** (JSON) + **OpenTelemetry** traces + **Prometheus** metrics + Grafana | Request tracing & auditability. |
| ADR-015 | Demo mode | `DEMO_MODE` only in development/staging; demo rows flagged `isDemo`/`DEMO`, never executable except on a local fork; persistent UI banner | Sales demos without misleading anyone; prompt forbids fabricated opps in production. |
| ADR-016 | Lint/format | **oxlint** (type-aware via tsgolint on TS 7) + Prettier | typescript-eslint doesn't support TypeScript 7. |

---

## 3. System Architecture & Diagrams

> ✅ **Done** — full version in [docs/architecture.md](docs/architecture.md): 12 diagrams (D0 overview, D1 components, D2 trust boundaries, D3 package layers, D4 detection pipeline, D5 manual, D6 semi-auto, D7/D8 state machines, D9 automated onboarding, D10 automated loop, D11 emergency ladder), plus a component catalogue, Redis keyspace, failure handling, limit-enforcement matrix, latency budget and contract interface glossary. SVG/PNG exports in `docs/diagrams/` (`./scripts/render-diagrams.sh --png`). The diagrams below are the short version.

### 3.1 Component diagram

```mermaid
flowchart LR
  subgraph Client
    FE[React + Vite + wagmi<br/>Dashboard]
    W[(User Wallet<br/>MetaMask / WalletConnect)]
  end

  subgraph Backend
    API[API Service<br/>Fastify REST + WS]
    IDX[Pool Indexer Worker<br/>discovery + events]
    PM[Price Monitor Worker<br/>reserves / ticks]
    ENG[Arbitrage Engine Worker<br/>graph + sim + rank]
    EXE[Execution Worker<br/>automated strategies]
    TRK[Tx Tracker Worker<br/>confirmations + realized PnL]
  end

  subgraph Data
    PG[(PostgreSQL<br/>Prisma)]
    RD[(Redis<br/>cache + BullMQ + pub/sub)]
  end

  subgraph Chain[EVM Networks]
    RPC[RPC Pool<br/>failover + rate limit]
    PRIV[Private Relay<br/>Flashbots / MEV-Blocker]
    EXC[ArbExecutor + Adapters<br/>+ Flash-loan modules]
    DEX[(DEX Pools<br/>UniV2 / Sushi / UniV3 ...)]
    FL[(Aave V3 / Balancer Vault)]
  end

  FE <-- REST/WS --> API
  FE -- sign tx --> W -- send tx --> RPC
  API <--> PG
  API <--> RD
  IDX --> RPC
  PM --> RPC
  IDX --> PG
  PM --> RD
  RD --> ENG
  ENG --> PG
  ENG -- publish opps --> RD -- WS fanout --> API
  EXE --> RD
  EXE -- signed by operator key --> PRIV --> EXC
  RPC --> EXC
  EXC --> DEX
  EXC --> FL
  TRK --> RPC
  TRK --> PG
```

### 3.2 Opportunity → execution flow (manual / semi-auto)

```mermaid
sequenceDiagram
  autonumber
  participant U as User
  participant FE as Frontend
  participant API as API
  participant ENG as Engine
  participant RPC as RPC/Fork
  participant C as ArbExecutor
  U->>FE: Connect wallet (SIWE login)
  ENG->>RPC: Read reserves/ticks (multicall)
  ENG->>ENG: Graph search → exact bigint sim → net profit
  ENG-->>API: Opportunity (ESTIMATED)
  API-->>FE: WS opportunities.update
  U->>FE: Click "Simulate"
  FE->>API: POST /opportunities/:id/simulate
  API->>RPC: eth_call executeArb(...) at latest block
  API-->>FE: SIMULATED result (+ gas, minOut, minProfit)
  U->>FE: Click "Execute" (signs tx)
  FE->>RPC: send tx (or private relay)
  RPC->>C: executeArb(route, amountIn, minProfit, deadline)
  C->>C: swaps → check minOut each hop → check profit ≥ minProfit
  alt conditions OK
    C-->>RPC: success + ArbExecuted event
  else fail
    C-->>RPC: revert (atomic, nothing changes)
  end
  API->>RPC: Tx tracker polls receipt
  API-->>FE: WS execution.update (REALIZED profit / revert reason)
```

### 3.3 Automated mode flow

```mermaid
sequenceDiagram
  participant U as User
  participant F as ExecutorFactory
  participant V as UserExecutor (owned by user)
  participant EXE as Execution Worker (operator key)
  U->>F: deployExecutor() — user is owner
  U->>V: setOperator(platformOperator, limits{maxTrade, dailyCap, tokens, adapters, expiry})
  U->>V: deposit capital (or rely on flash loans)
  EXE->>EXE: Strategy rules match opp (off-chain checks)
  EXE->>V: executeArb(...) via private relay
  V->>V: ON-CHAIN limit checks + min-profit check
  U->>V: pause() / revokeOperator() / withdraw() at any time
```

### 3.4 Execution capital modes (explain these in UI)

> ✅ **Spec done.** See [docs/ux/capital-modes.md](docs/ux/capital-modes.md) for the canonical UI copy, valid mode combinations, the "what you're about to sign" panel, the automated authorization step, disabled-reason codes and copy rules. Clickable prototype: [docs/ux/prototypes/capital-modes.html](docs/ux/prototypes/capital-modes.html). Built in P6.9 / P6.10. **Three open decisions (OD-1..3) need answers before Phase 4.**

| Mode | Capital source | Permissions needed | Who signs |
|---|---|---|---|
| User-funded, manual | User's wallet → executor in same tx (`transferFrom` exact amount) | Exact-amount ERC-20 approval to executor | User |
| Flash-loan, manual | Aave/Balancer flash loan | None beyond gas | User |
| Automated | Funds deposited in user's own executor, or flash loan | User grants operator role with on-chain limits | Platform operator key (bounded) |

---

## 4. Repository Structure

> ✅ **Scaffolded and running locally** (no Docker). `infra/` (Dockerfiles, Compose, monitoring) is **deferred to Phase 8** by decision; services run natively (Postgres, Redis, anvil). See [README.md](README.md) for setup.
> Legend: ✅ implemented · 🟨 partial · ⬜ empty package with README (built in a later phase).

```
dex-arbitrage/
├── apps/
│   ├── web/                      ✅ React 19 + Vite 8 + Tailwind 4 + React Query + React Router 7
│   │   └── src/
│   │       ├── app/              ✅ App (wagmi, React Query, RainbowKit, auth, live, toasts, router), Layout
│   │       ├── pages/            ✅ the 8 pages (Phase 6)
│   │       ├── components/       ✅ ui/ (design system), domain/ (wallet bar, funding cards, sign review, route graph, waterfall, executor)
│   │       ├── hooks/            ✅ React Query hooks, live WS cache patching, executor reads, chain tx
│   │       ├── lib/              ✅ api client, SIWE auth, ws client, wagmi config, formatting, forms (Zod), tx state machine, csv
│   │       └── test/             ✅ MSW API, in-memory JSON-RPC node, wagmi mock connector, page + terminal + wallet tests
│   ├── api/                      🟨 Fastify 5: /api/v1/health, /api/v1/networks, OpenAPI at /docs,
│   │   └── src/{app,health,routes}/   request ids, bigint-safe serializer, uniform errors
│   └── worker/                   🟨 Redis heartbeat + graceful shutdown (BullMQ queues from Phase 2)
├── packages/
│   ├── shared/                   ✅ domain enums, exact bigint money helpers (mulDiv, bps, minOut, JSON)
│   ├── config/                   ✅ Zod env validation (ADR-010/015 rules), network registry (8 chains, no unverified addresses)
│   ├── chain/                    🟨 probeRpc (viem); RPC pool/gas/relay in Phase 2
│   ├── db/                       🟨 probePostgres/probeRedis, heartbeat key; Prisma in P1.5
│   ├── amm-math/                 ⬜ Phase 2
│   ├── dex-adapters/             ⬜ Phase 2
│   ├── engine/                   ⬜ Phase 3
│   └── contracts-sdk/            ⬜ Phase 4
├── contracts/                    🟨 Hardhat 3 + Foundry sharing src/, solc 0.8.28, OZ v5
│   ├── src/adapters/IDexAdapter.sol            ✅
│   ├── src/flashloan/IFlashLoanProvider.sol    ✅
│   ├── src/libraries/  test/  test/mocks/  test-foundry/  scripts/deploy/   ⬜ Phase 4
│   ├── hardhat.config.ts  foundry.toml
├── e2e/                          ✅ Playwright 11-step scenario on the local DEX fixture chain 31338, k6 load test, failure drills (Phase 7)
├── docs/                         ✅ architecture, requirements, engineering rules, ADRs, UX spec, diagrams
├── scripts/                      ✅ check-golden-rules.sh, render-diagrams.sh
├── .github/                      ✅ PR + issue templates (CI workflows in P1.12)
├── infra/                        ⏸ deferred to Phase 8 (Docker, Compose, monitoring)
├── .env.example  .nvmrc (Node 24)
├── turbo.json  pnpm-workspace.yaml  package.json  tsconfig.base.json
└── README.md
```

**Conventions**
- Workspace packages are consumed as TypeScript source (`"exports": "./src/index.ts"`, `moduleResolution: Bundler`); `tsx` runs api/worker, Vite bundles web. A build step for deployables comes with Phase 8.
- Dependency direction is enforced by D3 in [docs/architecture.md](docs/architecture.md#d3--package-dependency-layers): `web` never imports `db`, `chain` or `engine`.
- **Node 24 LTS** (`.nvmrc`). Node 20 reached end-of-life in April 2026, and Vitest 5 / jsdom 31 require Node ≥ 22.
- **API port 4000** (3000 is commonly taken by other local dev servers).

## 5. Prerequisites & Local Environment

### 5.1 Tools

> ✅ **Done.** Run **`pnpm preflight`** to check every tool, local service and credential, scoped to the current phase (`--phase N` to preview, `--offline`, `--json`). Source: `tools/src/checks.ts`.

| Tool | Min version | Needed from | This machine |
|---|---|---|---|
| Node.js (via nvm, `.nvmrc`) | 22.12 (pinned 24 LTS) | Phase 0 | 24.22.3 ✔ |
| pnpm | 9.15.9 (`packageManager`) | Phase 0 | 9.15.9 ✔ |
| git | 2.30 | Phase 0 | 2.34.1 ✔ |
| Foundry (forge, anvil, cast) | 1.0 | Phase 1 | 1.5.1 ✔ |
| PostgreSQL (server + `psql`) | 14 | Phase 1 | 14.24 ✔ (role `arb` still to create: README step 2) |
| Redis (server + `redis-cli`) | 6 | Phase 1 | 6.0.16 ✔ |
| Slither | 0.10 | Phase 4 (P4.13) | missing: `pipx install slither-analyzer` |
| Docker | 24 | Phase 8 | 29.9.1 ✔ |
| Chrome (optional, diagram export) | n/a | n/a | 155 ✔ |

solc is not installed separately: Hardhat and Foundry download the pinned 0.8.28.

### 5.2 Accounts / credentials you will need

> ✅ **Guide done:** [docs/setup/credentials.md](docs/setup/credentials.md) covers why each one is needed, how to get it, the exact `.env` lines and security notes. `pnpm preflight` **tests** each configured credential against the real service (chainId match, archive access, testnet balance) and never prints secrets. **No accounts are needed until Phase 2.**

| Credential | Needed from | `.env` variable(s) | Preflight verifies | Label |
|---|---|---|---|---|
| RPC provider: Ethereum + one L2, ideally two providers | Phase 2 | `RPC_URLS_1`, `RPC_URLS_42161` / `RPC_URLS_8453` | chainId per URL, fallback present | 🔑 |
| Archive RPC for pinned fork tests | Phase 2 | `FORK_RPC_URL`, `FORK_BLOCK_NUMBER` | mainnet, block ≤ head, historical state readable | 🔑 |
| Price data | Phase 3 | none (on-chain via RPC); `COINGECKO_API_KEY` optional | presence | 🌐 |
| Private relay (Ethereum) | Phase 5 | `PRIVATE_RELAY_URL_1` | answers on chainId 1 | 🌐 |
| WalletConnect / Reown project ID | Phase 6 | `VITE_WALLETCONNECT_PROJECT_ID` | 32-hex format | 🔑 |
| Etherscan API key | Phase 8 | `ETHERSCAN_API_KEY` | format | 🔑 |
| Sepolia test ETH for the deployer | Phase 8 | `RPC_URLS_11155111`, `DEPLOYER_ADDRESS` (public address only) | balance > 0 | 🌐 |
| Secret manager / KMS for the operator key | Phase 8 | `OPERATOR_KMS_KEY_ID` | presence | 🔑 |

Hygiene checks also run every time: `.env` is mode 600 and git-ignored, and no secret sits in a `VITE_*` variable (those ship in the public bundle).

### 5.3 Environment variables (`.env.example`)

> ✅ **Done.** Reference: [docs/setup/environment.md](docs/setup/environment.md) covers every variable (default, phase, secret or not), per-environment rules and the variables planned for later phases. Template: [`.env.example`](.env.example).

**One source of truth, enforced:** `packages/config/src/env.ts` (Zod schema) ⇄ `.env.example` ⇄ `docs/setup/environment.md`. `env-sync.test.ts` fails CI if a variable exists in only one of them, if `.env.example` stops being a valid dev config, or if it ever contains a secret value.

| Group | Variables |
|---|---|
| Runtime | `NODE_ENV`, `APP_ENV`, `DEMO_MODE`, `LOG_LEVEL` |
| API | `API_HOST`, `API_PORT` (4000), `CORS_ORIGINS` |
| Data / local chain | `DATABASE_URL`, `REDIS_URL`, `LOCAL_RPC_URL` |
| Chains & credentials | `RPC_URLS_<chainId>`, `PRIVATE_RELAY_URL_<chainId>`, `FORK_RPC_URL`, `FORK_BLOCK_NUMBER`, `COINGECKO_API_KEY`, `ETHERSCAN_API_KEY`, `DEPLOYER_ADDRESS`, `OPERATOR_KEY_SOURCE`, `OPERATOR_KMS_KEY_ID` |
| Frontend (public bundle) | `VITE_API_URL`, `VITE_WALLETCONNECT_PROJECT_ID` |
| Planned (added with their phase) | `JWT_SECRET`, `JWT_*_TTL_SEC`, `SIWE_DOMAIN`, `SIWE_URI` (P5.1) · `OPERATOR_PRIVATE_KEY` (dev only, P5.15) · `VITE_WS_URL` (P5.13) · `RATE_LIMIT_*` (P5.12) · `CONFIRMATIONS_<chainId>` (P5.16) |

**Validated at boot (fail fast, every problem listed at once):**
- Formats for URLs, ports, block numbers, addresses (a private key in `DEPLOYER_ADDRESS` is rejected) and the WalletConnect ID.
- `RPC_URLS_<id>` / `PRIVATE_RELAY_URL_<id>`: `<id>` must exist in the network registry, and every URL must be well-formed (redacted in errors).
- Tier rules: no `DEMO_MODE` in production (ADR-015); `env-dev-only` operator key only in development/test (ADR-010); `DATABASE_URL` required in staging and production; production also requires `NODE_ENV=production`, https non-localhost CORS origins and `OPERATOR_KMS_KEY_ID`.

`pnpm preflight` adds `.env` hygiene on top: typo'd or unknown keys (with "did you mean"), file mode 600, git-ignored, no secrets in `VITE_*`.

---

## Phase 0 — Kickoff & Conventions (Day 1)

**Goal:** repo skeleton, tooling and conventions in place before any feature code.

- [x] **P0.1** `git init`, `.gitignore`, `.editorconfig`, `.gitattributes`, **proprietary** `LICENSE` (SPDX `UNLICENSED`).
- [x] **P0.2** Create pnpm workspace + Turborepo (`pnpm-workspace.yaml`, `turbo.json`, root `package.json` scripts: `build`, `dev`, `test`, `lint`, `typecheck`).
- [x] **P0.3** `tsconfig.base.json` (strict, `target: ES2022`, `noUncheckedIndexedAccess: true`).
- [x] **P0.4** *(amended by ADR-016: **oxlint** + Prettier, because typescript-eslint doesn't support TypeScript 7)* ESLint (flat config) + Prettier + `eslint-plugin-no-floating-point`-style rule: ban `parseFloat`/`Number()` on amount fields via custom lint rule or code review checklist.
- [x] **P0.5** Husky + lint-staged + commitlint (Conventional Commits).
- [x] **P0.6** Write ADR-001 … ADR-015 (one short file each) in `docs/adr/`.
- [x] **P0.7** `docs/architecture.md` with diagrams from §3.
- [x] **P0.8** GitHub repo + branch protection on `main` (PR + CI required). *Done: private repo `Ankit2606/DEX-Arbitrage`. Branch protection deferred: not available for private repos on the free plan. Work is committed directly to `main`; run `pnpm verify` before every push.*

**DoD:** `pnpm install && pnpm lint && pnpm typecheck` pass on an empty skeleton; ADRs committed.

---

## Phase 1 — Architecture & Foundation

**Goal:** every app boots, talks to Postgres + Redis in Docker, DB schema migrated, network registry loaded, contracts project compiles.

### 1A. Infrastructure
- [x] **P1.1** ~~Docker~~ **Local services** (decision: no Docker until Phase 8): native Postgres + Redis + `pnpm anvil`; setup in README. *Originally:* `infra/compose/docker-compose.dev.yml`: `postgres:16`, `redis:7`, `anvil` (Foundry image, `--fork-url $FORK_RPC_URL --fork-block-number $FORK_BLOCK_NUMBER`), with healthchecks and named volumes.
- [x] **P1.2** `.env.example` (§5.3) + `packages/config/src/env.ts` validating env with Zod (fail fast on boot).

### 1B. Shared packages
- [x] **P1.3** `packages/shared` (done; `ChainId` lives in the config registry instead; `toUnits`/`fromUnits` are exact string↔bigint, no rounding): enums (`ChainId`, `DexType`, `PoolType`, `OpportunityStatus`, `ExecutionStatus`, `ExecutionMode`, `ResultKind = ESTIMATED|SIMULATED|REALIZED|DEMO`), bigint helpers (`toUnits`, `fromUnits`, `mulDiv`, JSON bigint serializer → string).
- [x] **P1.4** *Done: Ethereum, Arbitrum and Base verified (Uniswap V2/V3, SushiSwap V2, Balancer V2, Aave V3, core tokens) from official sources and proven on-chain with `pnpm registry:verify` (82/82 checks). Optimism, Polygon, BSC stay empty per ADR-006. See `packages/config/networks/README.md`.* `packages/config`: network registry, one JSON per chain validated by Zod:

```jsonc
// packages/config/networks/1.json  (addresses verified from official docs, never guessed)
{
  "chainId": 1, "name": "Ethereum", "nativeToken": { "symbol": "ETH", "decimals": 18 },
  "wrappedNative": "0x…WETH",
  "rpcEnvVar": "RPC_URLS_1", "privateRelayEnvVar": "PRIVATE_RELAY_URL_1",
  "blockTimeMs": 12000,
  "gas": { "type": "eip1559", "maxPriorityFeeGwei": "1", "l1DataFee": false },
  "dexes": [
    { "key": "uniswap-v2", "type": "UNISWAP_V2", "factory": "0x…", "router": "0x…", "feeBps": 30 },
    { "key": "sushiswap",  "type": "UNISWAP_V2", "factory": "0x…", "router": "0x…", "feeBps": 30 },
    { "key": "uniswap-v3", "type": "UNISWAP_V3", "factory": "0x…", "quoterV2": "0x…", "feeTiers": [100,500,3000,10000] }
  ],
  "flashLoanProviders": [
    { "key": "balancer-v2", "vault": "0x…", "feeBps": 0 },
    { "key": "aave-v3", "pool": "0x…", "feeSource": "onchain" }
  ],
  "tokens": [ { "symbol": "USDC", "address": "0x…", "decimals": 6, "allowlisted": true } ],
  "deployments": { "arbExecutorFactory": null, "adapters": {} }
}
```
  Add stub files for 137, 42161, 10, 8453, 56 with `dexes: []` until verified. **Do not assume a DEX/flash-loan provider exists on a chain.**

### 1C. Database
- [x] **P1.5** `packages/db/prisma/schema.prisma` — all models from §15. *Done (Prisma 7.10.1, `pg` adapter). Deviations: `maxGasPriceWei` (wei, not gwei), `dailySpendLimitUsd`, `Pool.feePips` + `Pool.isDemo`. DB-level CHECK invariants listed in `packages/db/README.md`.*
- [x] **P1.6** `prisma migrate dev --name init`; repositories for each aggregate. *Done: `init` + `pool_demo_flag` migrations, generated with `prisma migrate diff` (`pnpm db:migrate:new`) because the local role can't create a shadow DB. Repositories: registry, opportunities, users/wallets, audit. Strategy and execution repositories come with their flows (P5.x).*
- [x] **P1.7** Seed script: networks, DEXs, allowlisted tokens from config. Separate `seed:demo` that inserts 🧪 demo opportunities with `isDemo = true`. *Done: `pnpm db:seed` / `pnpm db:seed:demo` (idempotent; demo refused in production and without `DEMO_MODE=true`).*

### 1D. Apps skeletons
- [x] **P1.8** `apps/api`: Fastify, pino logger, request-id plugin, `/api/v1/health` (checks PG, Redis, RPC per chain), Swagger UI at `/docs`.
- [x] **P1.9** `apps/worker`: BullMQ connection, graceful shutdown (SIGTERM drains jobs), heartbeat to Redis. *Done: BullMQ 6, first queue `maintenance` (expires stale opportunities every 30 s); SIGTERM waits for in-flight jobs, 25 s hard deadline.*
- [x] **P1.10** `apps/web`: Vite React TS, Tailwind, React Router, React Query, layout shell + sidebar with 8 pages (empty states).
- [x] **P1.11** `contracts/`: Hardhat (TS) + Foundry side-by-side, OpenZeppelin v5, solc `0.8.28` (Hardhat 3), optimizer on; compile empty `ArbExecutor.sol`.

### 1E. CI
- [x] **P1.12** `.github/workflows/ci.yml`: install → lint → typecheck → unit tests → `prisma validate` → `hardhat compile` → `forge build`. Postgres/Redis service containers. *Also: golden rules, format, migrate on an empty DB, drift check, idempotent seed, integration tests (Postgres, Redis, anvil).*

**Tests:** env validation test, config registry schema test (all JSON files valid, no duplicate addresses, checksummed), DB migration test (migrate up on empty DB), health endpoint test.

**Commands**
```bash
pnpm install
nvm use                     # Node 24 (.nvmrc)
pnpm anvil &                # local chain on :8545
pnpm db:migrate
pnpm db:seed:demo           # or db:seed (registry only)
pnpm dev            # turbo runs api, worker, web in parallel
curl localhost:4000/api/v1/health
open http://localhost:5173 ; open http://localhost:4000/docs
```

**DoD:** `pnpm dev` brings all services healthy (local Postgres/Redis/anvil); health endpoint green; schema migrated & seeded; CI green.

**Limitations to note:** no chain data yet; DEX addresses verified for Ethereum, Arbitrum and Base only.

---

## Phase 2 — DEX Integration

**Goal:** discover pools and read live, exact state for **Uniswap V2 + SushiSwap** on one network, then **Uniswap V3**, through a common adapter interface.

### 2A. Chain layer (`packages/chain`)
- [x] **P2.1** `RpcPool`: multiple viem transports per chain, priority + health scoring, automatic failover on error/timeout, per-endpoint rate limiter (token bucket), retry with exponential backoff + jitter.
- [x] **P2.2** **RPC consistency guard:** track `blockNumber` per endpoint; reject reads from an endpoint lagging > N blocks; all reads in one evaluation cycle pinned to the same `blockNumber`.
- [x] **P2.3** Multicall3 batching helper (chunked, with partial-failure handling).
- [x] **P2.4** Gas oracle: EIP-1559 `baseFee` + priority fee; L2 L1-data-fee estimation (Arbitrum `NodeInterface`, OP-stack `GasPriceOracle`) — network-specific. *Done; Multicall3 and both L1-fee oracles added to the registry and proven on-chain by `registry:verify` (87/87).*

### 2B. Adapter interface (`packages/dex-adapters`)
- [x] **P2.5** Define the interface: *(done, plus `chainId`, token decimals on `PoolMeta`, `Ratio` prices and shared pure helpers `quoteState` / `spotPriceOf` / `liquidityUsdOf`)*

```ts
export interface IDexAdapter {
  readonly key: string;              // "uniswap-v2"
  readonly type: DexType;            // UNISWAP_V2 | UNISWAP_V3 | CURVE | BALANCER ...
  discoverPools(opts: { tokens: Address[]; fromBlock?: bigint }): Promise<PoolMeta[]>;
  fetchState(pools: PoolMeta[], blockNumber: bigint): Promise<PoolState[]>;   // reserves / sqrtPrice+liquidity+ticks
  quote(state: PoolState, tokenIn: Address, amountIn: bigint): QuoteResult;    // pure, exact bigint, no RPC
  quoteOnChain?(pool: PoolMeta, tokenIn: Address, amountIn: bigint, block: bigint): Promise<bigint>; // verification
  spotPrice(state: PoolState, base: Address): { num: bigint; den: bigint };   // display only
  feeBps(pool: PoolMeta): number;
  liquidityUsd(state: PoolState, prices: PriceMap): bigint;
  encodeSwap(hop: RouteHop): { adapterId: number; data: Hex };                 // for ArbExecutor
  estimateHopGas(pool: PoolMeta): bigint;
}
```
- [x] **P2.6** `AdapterRegistry` keyed by `(chainId, dexKey)`; engine only depends on `IDexAdapter`.

### 2C. Pure AMM math (`packages/amm-math`)
- [x] **P2.7** Constant product: `getAmountOut(amountIn, rIn, rOut, feeBps)` exactly matching `UniswapV2Library` (`amountIn*997*rOut / (rIn*1000 + amountIn*997)`), `getAmountIn`.
- [x] **P2.8** Uniswap V3: port `TickMath`, `SqrtPriceMath`, `SwapMath.computeSwapStep`, `FullMath.mulDiv` to bigint; swap loop across initialized ticks using fetched tick bitmap + tick liquidity. *Done: differential-tested against `@uniswap/v3-sdk` (incl. whole multi-tick swaps); throws `InsufficientTickData` past the fetched window. V2 (P2.7) matches the deployed UniswapV2Router02 on 60 vectors.*

### 2D. Adapters
- [x] **P2.9** `UniswapV2Adapter` (configurable factory/fee → reused for SushiSwap, PancakeSwap V2 later): discovery via `PairCreated` logs + `getPair` for allowlisted pairs; state via `getReserves`. *Done: fork test matches router `getAmountsOut` to the wei on Ethereum, Arbitrum and Base.*
- [x] **P2.10** `UniswapV3Adapter`: discovery via `factory.getPool(t0,t1,fee)` per fee tier; state = `slot0`, `liquidity`, tick bitmap words ±N around current tick, `ticks(i)`; `quoteOnChain` via QuoterV2 `eth_call`. *Done: ±2 bitmap words by default; fork test matches QuoterV2 to the wei, and quotes beyond the window throw `InsufficientTickData`.*
- [x] **P2.11** **Pool validation filter** (anti fake-pool): pool must come from the configured factory (verify `factory()` and CREATE2 address), both tokens allowlisted or passing token-safety checks, min liquidity USD threshold. *Done: authenticity = factory `getPair`/`getPool` == pool **and** `pool.factory()` == factory, instead of CREATE2 recomputation (same guarantee, no init-code hashes; see dex-adapters README).*
- [x] **P2.12** **Token safety checks** (`TokenSafetyService`): decimals sane, no fee-on-transfer (simulate transfer on fork / known list), not rebasing, not blacklisted pattern; store result on `Token.riskFlags`. *Done: transfer simulated by injecting `TransferProbe` code at a pool via `eth_call` state override; blacklist/proxy are informational flags (USDC/USDT have them).*

### 2E. Workers
- [x] **P2.13** `pool-indexer` job: periodic discovery → upsert `Pool` rows. *Done: per verified chain with `RPC_URLS_<id>`, every 10 min. It runs discover → state → prices → validation → token safety → upsert. Live run (2026-12-04, public RPCs): Ethereum 35 pools discovered, 29 validated; Base 6 → 5; Arbitrum 6 → 4.*
- [x] **P2.14** `price-monitor` job: subscribe to `newHeads` (WS) or poll; on each block multicall-fetch states for active pools, write to Redis (`pool:state:{chainId}:{address}`), sample to `PoolSnapshot` every N blocks; listen to `Sync`/`Swap` events to refresh only changed pools. *Done: polling (ADR-007). It refreshes only pools that emitted Sync/Swap/Mint/Burn (topic-only `eth_getLogs`, filtered locally), with a full refresh and snapshot about once a minute. The registry `blockTimeMs` for Base was corrected to 200 ms (measured), and `registry:verify` now checks block time.*

**Tests**
- Unit: V2 `getAmountOut` vs. hard-coded vectors from Uniswap repo; V3 swap step vs. Uniswap SDK outputs; property tests (fast-check) – output never exceeds reserve, monotonic in amountIn.
- **Fork tests (pinned block):** for 20 real pools, local `quote()` == on-chain router `getAmountsOut` / QuoterV2 exactly (V2) or within 0 wei (V3 when ticks fetched fully).
- RPC failover test: mock endpoint returning errors/timeouts → pool switches; lagging endpoint rejected.

**Commands**
```bash
anvil --fork-url $FORK_RPC_URL --fork-block-number $FORK_BLOCK_NUMBER --port 8545
pnpm --filter @arb/amm-math test
pnpm --filter @arb/dex-adapters test:fork
pnpm --filter @arb/worker dev:indexer
```

**DoD:** pools for allowlisted tokens on 3 DEXs indexed; live state in Redis updated per block; local quotes match on-chain quotes in fork tests.

**Limitations:** V3 tick data window limits large-trade accuracy (verify with QuoterV2); WS subscriptions need a provider supporting `eth_subscribe`. 🔑

---

## Phase 3 — Arbitrage Engine

**Goal:** turn pool states into ranked, exactly-simulated, net-profit opportunities.

### 3A. Graph
- [x] **P3.1** `TokenGraph`: nodes = tokens, directed edges = (pool, tokenIn→tokenOut). Rebuilt incrementally when pool states change (only affected edges). *Done: `TokenGraph.update` re-weights only the changed pools' edges.*
- [x] **P3.2** Edge weight for **candidate search only**: `w = -ln(effectiveRate)` incl. fee (float is OK here; never used for profit numbers). *Done: `// float-ok`, never persisted (ADR-012).*

### 3B. Route discovery
- [x] **P3.3** **Simple 2-pool**: for each token pair with ≥2 pools, compare marginal rates → candidate if `rateA_out * rateB_back > 1 + threshold`. *Done: the 2-hop cycles of the same search (`SIMPLE`).*
- [x] **P3.4** **Triangular / multi-hop**: bounded DFS from configured base tokens (WETH, USDC, USDT, DAI), `maxDepth` configurable (default 3, max 4), cycle must return to the start token, prune when cumulative log-weight can't become negative. Optional: Bellman-Ford / SPFA negative-cycle detection for larger graphs. *Done: structural `CycleIndex` + weight-pruned `findCycles` fallback; depth 2–4.*
- [x] **P3.5** Incremental search: only re-evaluate cycles touching pools that changed in the last block (index `pool → cycles` cache). *Done: pool → cycles index; 2,000 pools: median 2.2 ms per block (docs/performance.md).*
- [x] **P3.6** Limits: token allowlist, max pools per pair, min liquidity, max candidates per block (protect CPU). *Done: `selectPools` + `maxCandidatesPerBlock`; index rebuild rate-limited.*

### 3C. Exact simulation & sizing
- [x] **P3.7** `simulateRoute(route, amountIn, states)` → per-hop exact `bigint` output using adapter `quote()`; returns hop amounts, price impact per hop, fees per hop. *Done.*
- [x] **P3.8** **Trade-size optimizer**: closed-form optimum for 2×V2 pools; general case golden-section / ternary search over `amountIn` on `profit(amountIn)` (concave for AMMs) bounded by `[minTrade, min(maxTrade, liquidity cap)]`, integer steps. *Done: closed form verified against brute force; ternary within 1 ppm of it.*
- [x] **P3.9** Optional **flash-loan sizing**: compare user-funded vs. flash-loan (fee from provider config/on-chain). *Done: Balancer/Aave fees read on-chain by the worker, rounding reproduced exactly; user-funded alternative kept in the breakdown.*

### 3D. Profit & risk
- [x] **P3.10** `ProfitCalculator` — auditable breakdown object stored as JSON: *Done: `packages/engine/src/profit`, bigint only, strict CI check without escape hatch.*

```
finalOutput, initialCapital,
grossProfit       = finalOutput − initialCapital          (fees already inside AMM output; dexFees also reported separately for audit)
gasUnits          = Σ hopGas + executorOverhead (+ flashLoanOverhead)
gasCostNative     = gasUnits × (baseFee + priorityFee) (+ L1 data fee on L2s)
gasCostInToken    = gasCostNative × price(native→startToken)  (on-chain price source)
flashLoanFee      = amount × feeBps / 10_000
netProfit         = grossProfit − gasCostInToken − flashLoanFee − otherCosts
profitBps         = netProfit × 10_000 / initialCapital
minProfit         = max(strategy.minNetProfit, netProfit × safetyFactor)
minOut per hop    = expectedOut × (10_000 − maxSlippageBps) / 10_000
estimatedAt, blockNumber
```
- [x] **P3.11** `RiskScorer` (0–100): hop count, smallest pool liquidity, price impact, token risk flags, pool age, state staleness (blocks behind), volatility, V3 tick-window coverage. Output reasons list. *Done.*
- [x] **P3.12** **Staleness guard**: opportunity expires when `currentBlock − blockNumber > maxAgeBlocks`; status `EXPIRED`. *Done: worker expires rows priced before `head − maxAgeBlocks`.*
- [x] **P3.13** Ranking: by `netProfitUsd` then risk; dedupe equivalent routes. *Done.*

### 3E. Transaction simulation
- [x] **P3.14** `SimulationService`: build exact `ArbExecutor.executeArb` calldata (after Phase 4 — stub interface now), run `eth_call` / `debug_traceCall` at latest block on the RPC (or fork); parse revert reasons; return `SIMULATED` result with actual output and `estimateGas`. *Done with a PROVISIONAL `executeArb` ABI (architecture §3.6); Phase 4 finalizes it. Revert decoding for custom errors / Error / Panic.*
- [x] **P3.15** Engine worker: per block → candidate search → exact sim → filter `netProfit > 0 && ≥ threshold` → persist `ArbitrageOpportunity` + `ArbitrageRoute` → publish to Redis channel `opps:{chainId}`. *Done: `engine` queue triggered by price-monitor; ACTIVE rows upserted by `routeKey` (new column) so a route doesn't create a row per block.*

**Tests**
- Unit: profit calculator with fixed numbers (hand-computed expected values in test comments); optimizer finds known optimum for synthetic V2 pools; cycle search finds a planted cycle and ignores non-profitable ones; staleness expiry.
- **Controlled-liquidity fork test**: on anvil fork, create price discrepancy by doing a big swap on Sushi → engine must detect it, and estimated profit must match `eth_call` result within gas tolerance.
- Performance: benchmark search over 2 000 pools < 200 ms per block (record numbers in `docs/performance.md`).

**DoD:** engine emits correctly-priced opportunities for a manufactured discrepancy on the fork; no float in any profit path (grep check in CI: no `Number(`/`parseFloat` in `packages/engine/src/profit`).

**Limitations:** on mainnet, real opportunities are rare and quickly taken by MEV searchers — the engine will mostly report nothing; that's correct behavior.

---

## Phase 4 — Smart Contracts

**Goal:** audited-style, tested executor that performs atomic multi-hop arbitrage with optional flash loans.

### 4A. Contracts to write
- [x] **P4.1** `IDexAdapter.sol`: *Done: plus `IArbExecutor` (types, errors, events), `IFlashLoanReceiver`, minimal external interfaces.*
  ```solidity
  function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut,
                address recipient, bytes calldata data) external returns (uint256 amountOut);
  ```
- [x] **P4.2** `UniswapV2Adapter.sol` — swaps directly against the **pair** (no router): checks pair was created by the immutable factory, transfers already done by executor, computes out, calls `pair.swap`, verifies `amountOut ≥ minAmountOut`. *Done: CREATE2 pair check with a registry `initCodeHash` (proven on-chain by `registry:verify`); output computed from what the pair actually received.*
- [x] **P4.3** `UniswapV3Adapter.sol` — calls `pool.swap` with `sqrtPriceLimitX96`, implements `uniswapV3SwapCallback` that **verifies `msg.sender` is a pool from the canonical factory** (computed address) before paying. *Done: callback window in transient storage; partial fills revert.*
- [x] **P4.4** `ArbExecutor.sol`: *Done: clone-friendly (`initialize`, locked implementation), `ReentrancyGuardTransient`, operator limits per start token with generation-scoped counters, renounce disabled.*
  - Inherits `AccessControl` (or `Ownable2Step` + operator role), `Pausable`, `ReentrancyGuard`; uses `SafeERC20`.
  - Storage: `mapping(address => bool) allowedTokens`, `mapping(uint8 => address) adapters` (allowlisted), operator limits struct `{maxTradeSize, dailyCap, spentToday, dayStart, expiry}`.
  - `executeArb(Route calldata route, uint256 amountIn, uint256 minProfit, uint256 deadline, FundingMode mode)`:
    1. `whenNotPaused`, `nonReentrant`, `block.timestamp <= deadline`, caller is owner or operator within limits.
    2. Validate every hop: adapter allowlisted, tokens allowlisted, path continuity, route ends in start token.
    3. Record `balanceBefore` of start token.
    4. Funding: `USER` → `safeTransferFrom(msg.sender, this, amountIn)` (exact amount); `INTERNAL` → use deposited balance; `FLASH` → call flash-loan module.
    5. For each hop: `safeTransfer` exact amount to adapter (or `forceApprove` exact then reset to 0), call `adapter.swap(..., minOutHop, address(this))`, measure **actual balance delta** (handles weird tokens).
    6. `profit = balanceAfter − balanceBefore − (flash fee)`; `require(profit >= minProfit, InsufficientProfit())`.
    7. Pay out profit per policy (to owner/caller), emit `ArbExecuted(routeHash, amountIn, amountOut, profit, gasleft-based info)`.
  - Custom errors (`DeadlineExpired`, `TokenNotAllowed`, `AdapterNotAllowed`, `InsufficientProfit`, `InvalidRoute`, `LimitExceeded`, `UnauthorizedCallback`).
  - **No** generic `call(target, data)` function. **No** `delegatecall`.
  - `pause()/unpause()` (owner + guardian role), `rescueERC20(token, to, amount)` and `rescueNative` — owner only, emit events.
- [x] **P4.5** Flash-loan modules (separate files, enabled per network): *Done: shared stateless modules with transient (initiator, hash) checks; Balancer mulUp / Aave half-up fees.*
  - `BalancerFlashLoan`: `vault.flashLoan(this, tokens, amounts, data)`; `receiveFlashLoan` checks `msg.sender == vault` **and** an internal `_flashInProgress` flag/`expectedHash` set by the executor in the same tx; repays principal + fee.
  - `AaveV3FlashLoan`: `pool.flashLoanSimple`; `executeOperation` checks `msg.sender == pool && initiator == address(this)`; approves exactly `amount + premium`.
  - Both: revert if final balance < principal + fee + minProfit.
- [x] **P4.6** `ExecutorFactory.sol`: deploys per-user `ArbExecutor` (minimal proxy / clone with initializer, or plain `new`), user is owner; emits `ExecutorCreated(owner, executor)`. *Done: EIP-1167 clones; defaults copied at creation; guardian can only pause.*

### 4B. Test mocks (`contracts/test/mocks`)
- [x] **P4.7** `MockERC20`, `FeeOnTransferToken`, `RebasingToken`, `ReentrantToken` (calls back into executor on transfer), `ReturnsFalseToken`, `MaliciousAdapter`, `FakePool` (not from factory), V2 pair/factory mocks. *Done: `contracts/test/mocks` (CREATE2-deployed V2/V3 mocks so the adapters' address checks are exercised, plus Balancer/Aave lender mocks and attackers).*

### 4C. Tests
- [x] **P4.8** Hardhat unit tests: happy path 2-hop V2/V2, 3-hop triangular, min-profit revert, min-out revert per hop, deadline revert, paused revert, non-allowlisted token/adapter revert, rescue only by owner, events emitted, role management. *Done: 15 Hardhat + viem (node:test) tests.*
- [x] **P4.9** Foundry fuzz: random reserves & amounts → contract result == TS `amm-math` result (use FFI or fixture vectors); invariant: executor never ends a tx with less start-token balance than it started (+ profit) — i.e. any non-profitable path reverts. *Done: adapter == the 60 vectors captured from the deployed router (what `amm-math` is tested against), a fuzz vs the reference formula, and a non-vacuous invariant.*
- [x] **P4.10** Reentrancy tests with `ReentrantToken`; fake V3 callback attack test; flash-loan callback called by attacker → revert. *Done: `test-foundry/Security.t.sol`.*
- [x] **P4.11** **Fork tests** (pinned block): real Uniswap V2/Sushi/V3 + Balancer & Aave flash loans; manufacture discrepancy by a whale swap (`anvil_impersonateAccount`) then execute arb end-to-end. *Done: `test-foundry/fork/ForkArb.t.sol` (Balancer, Aave, internal funds; addresses from the registry). Engine → contracts end to end in `packages/engine/test/fork` (profit == estimate to the wei).*
- [x] **P4.12** Gas report (`hardhat-gas-reporter`, `forge snapshot`) committed; set budget per hop. *Done: fork-measured budgets (`test_fork_gasBudgets`), engine gas model recalibrated, `.gas-snapshot` checked in CI.*
- [x] **P4.13** Static analysis: `slither .` (zero high/medium unresolved), `solhint`. *Done: slither 0 high/medium (triage in contracts/README.md), solhint 0 warnings; both in CI.*
- [x] **P4.14** Deploy scripts (`scripts/deploy/*.ts`, Hardhat Ignition or plain): deploy adapters → factory → configure allowlists from `packages/config`; write addresses back to `networks/<chainId>.json` `deployments`; export ABIs to `packages/contracts-sdk`. *Done: `scripts/deploy/local.ts` + `deploy-core.ts` (registry-driven, adapters by `adapterId`); registry write-back opt-in and refused for local forks; `pnpm export-abis` → `@arb/contracts-sdk` with a drift test. Real-network entry scripts and keys: Phase 8.*

**Commands**
```bash
cd contracts
pnpm hardhat compile && pnpm hardhat test
REPORT_GAS=true pnpm hardhat test
forge test -vvv
forge test --fork-url $FORK_RPC_URL --fork-block-number $FORK_BLOCK_NUMBER --match-path test-foundry/fork/*
forge coverage
slither .
pnpm hardhat run scripts/deploy/local.ts --network localhost
```

**DoD:** ≥ 95% line coverage on executor/adapters/flash modules; all security tests pass; fork test executes a real profitable arb on manufactured liquidity; slither clean; ABIs exported.

**Limitations:** not externally audited — **do not deploy with real funds before a professional audit**.

---

## Phase 5 — Backend API, Workers & Execution

**Goal:** full REST/WS API, authenticated users, strategy management, simulation, execution orchestration, tx tracking and realized PnL.

### 5A. Auth & users
- [x] **P5.1** SIWE: `GET /auth/nonce`, `POST /auth/verify` (verify signature, domain, nonce, expiry, chainId) → access JWT (15 min) + httpOnly refresh cookie. Nonce single-use in Redis (replay protection). *Done: nonce consumed with an atomic DEL (works on Redis < 6.2), refresh rotation with family reuse detection, ERC-1271/6492 fallback via the chain client.*
- [x] **P5.2** API keys: create/revoke, store **SHA-256 hash only**, scopes (`read`, `simulate`, `strategy:write`). *Done: `arb_…` keys, SHA-256 at rest, scopes enforced per route; keys can't manage keys or admin.*
- [x] **P5.3** RBAC: `USER`, `ADMIN`. Admin routes for DEX/token allowlist & global kill switch. *Done: admin = session + ADMIN role; tokens/DEXes allowlist, user roles, global kill switch (D11), all audited.*

### 5B. REST endpoints (see §16)
- [x] **P5.4** Read endpoints: networks, dexs, tokens, pools (paginated, filterable). *Done.*
- [x] **P5.5** Opportunities: list (filters: chain, token, dex, minProfit, status; sort), detail with route + profit breakdown. *Done: demo rows only with DEMO_MODE and always flagged.*
- [x] **P5.6** `POST /opportunities/:id/simulate` → re-fetch state at latest block, re-run exact sim + `eth_call`; return `SIMULATED` result + ready-to-sign tx request (`to`, `data`, `value`, `gas`, `maxFeePerGas`). *Done: fresh state at a pinned block, exact re-sim, gas + L1 fee, `fundingOptions[]` with reason codes, executor ownership verified on-chain, eth_call → SIMULATED + tx request.*
- [x] **P5.7** `POST /arbitrage/execute`: *Done: manual returns the unsigned tx (+ `PENDING_SIGNATURE` trade, hash attach verified on-chain); automated runs static limit checks and kill switches, then queues jobId `opportunityId:strategyId`. The consuming worker is P5.15.*
  - Manual mode: returns unsigned tx for the wallet to sign (backend never signs for users); records `TradeExecution` as `PENDING_SIGNATURE`; FE posts back `txHash` (`PATCH /trades/:id`).
  - Automated mode: enqueue job for execution worker (only if strategy active + limits OK).
- [x] **P5.8** Trades & transactions: list/detail. *Done.*
- [x] **P5.9** Strategies CRUD + start/stop; validate config with Zod (all limits required for AUTOMATED). *Done: shared Zod discriminated union (every limit required for AUTOMATED), versioned configs, start checks executor + kill switches.*
- [x] **P5.10** Analytics: daily/weekly/monthly realized profit, success rate, gas spend, per-DEX & per-strategy performance (SQL aggregations / materialized views). *Done: SQL aggregations over REALIZED profit (materialized views deferred to Phase 7).*
- [x] **P5.11** Notifications: in-app (DB + WS), optional email/Telegram webhook (later). *Done: in-app (DB + WS `notifications:{userId}`); email/Telegram later.*
- [x] **P5.12** Cross-cutting: Zod validation on every route, `@fastify/rate-limit` (Redis store, per IP + per user), uniform error format `{ error: { code, message, requestId } }`, OpenTelemetry tracing, audit log for every state-changing request. *Done: Zod everywhere, Redis rate limits (user/IP), uniform errors, audit hook, OTel request spans (child spans in Phase 7).*

### 5C. WebSockets
- [x] **P5.13** `/ws` with JWT auth on connect; channels: `opportunities:{chainId}`, `executions:{userId}`, `strategies:{userId}`, `system`. Redis pub/sub fan-out so multiple API replicas work. Heartbeat/ping, backpressure (drop oldest), resubscribe on reconnect. *Done: anonymous public channels + JWT private channels (own id only), Redis `ws:*` fan-out + engine `opps:*` bridge, 30 s heartbeat, drop-oldest queue (500).*

### 5D. Execution & risk
- [x] **P5.14** `RiskManagementService.check(strategy, opp)`: max trade size, max gas price, min net profit, max slippage, allowed tokens/DEXs/networks, daily spend (Redis atomic counter + DB), global & per-user kill switch, circuit breaker after N consecutive reverts. *Done: `@arb/execution` RiskManagementService. Daily gas (per strategy) and USD (per user) budgets reserved atomically in Redis (Lua), seeded from Postgres when missing, settled to the receipt's actual cost; circuit breaker pauses the strategy after 3 consecutive reverts.*
- [x] **P5.15** Execution worker (automated): re-simulate at latest block → risk check → build tx → sign with **operator key from KMS** (dev: anvil key) → submit via private relay where available → record `Transaction` (`SUBMITTED`). Nonce manager per operator address (Redis lock). *Done: on-chain operator authorization checked, re-simulation from the operator, risk, Redis nonce lock, EIP-1559 signing (env key in dev; KMS in Phase 8), row written before broadcast, private relay when `PRIVATE_RELAY_URL_<id>` is set.*
- [x] **P5.16** Tx tracker worker: poll receipts, handle replaced/dropped tx, confirmations threshold per chain, decode `ArbExecuted` event / revert reason, record actual `gasUsed × effectiveGasPrice` (+ L1 fee), compute **REALIZED** profit → `ProfitRecord`; push WS update. *Done: confirmations per chain (L1 2, L2 1), `ArbExecuted` decoded, gas = gasUsed × effectiveGasPrice + L1 fee, REALIZED `ProfitRecord`; revert reason by replay; DROPPED on nonce reuse / never mined; WS + notifications.*
- [x] **P5.17** Worker recovery: on restart, reload `SUBMITTED` txs and resume tracking; idempotent jobs (jobId = opportunityId+strategyId). *Done: stateless tracker (reloads PENDING; runs at boot), reservations persisted per tx hash, idempotent jobs (BullMQ jobId + an execution check).*

**Tests:** Supertest/`fastify.inject` API tests (auth required, validation errors, rate limit 429), Prisma tests against test DB (Testcontainers), WS tests (subscribe, receive, auth reject), risk service unit tests (each limit), RPC failure tests, worker crash/restart recovery test, tx tracker with reverted tx.

**Commands**
```bash
pnpm --filter @arb/api dev
pnpm --filter @arb/worker dev
pnpm --filter @arb/api test
pnpm --filter @arb/worker test
```

**DoD:** OpenAPI spec complete at `/docs`; all endpoints from §16 implemented & tested; automated strategy executes on local fork respecting every limit; realized PnL recorded from receipts. *Met: `apps/worker/test/fork/automated.fork.test.ts` (5 limit refusals before signing, then a confirmed Balancer-flash execution with REALIZED PnL from the receipt).*

**Limitations:** operator key is a hot key — compromise is bounded only by on-chain limits; document rotation procedure.

---

## Phase 6 — Frontend Dashboard

**Goal:** professional trading dashboard covering all 8 pages, wired to real API, WS and wallet.

### 6A. Foundation
- [x] **P6.1** Design system: dark theme, Tailwind tokens, components (Card, DataTable w/ sort+filter+virtualization, Badge, Stat, Modal, Toast, Tabs). Use TanStack Table + Recharts (or lightweight-charts). *Done: dark theme tokens (`index.css` @theme, plus `accent-strong` for filled controls at 5.2:1), Card/Stat/Button/Field/Tabs/Stepper/Modal/Toast, DataTable = TanStack Table (exact bigint/USD sorting, global filter) + TanStack Virtual; charts with Recharts, route graph with React Flow.*
- [x] **P6.2** **Result-kind badges** everywhere: `ESTIMATED` (amber), `SIMULATED` (blue), `REALIZED` (green), `DEMO` 🧪 (striped, plus a global banner when `DEMO_MODE`). *Done: `ResultKindBadge` on every profit figure; DEMO rows striped 🧪 and never tradable; global DEMO MODE banner from `/health`.*
- [x] **P6.3** Amount formatting: bigint string from API → `formatUnits` → display; never `Number()` on raw amounts. *Done: `lib/format.ts` (viem `formatUnits`, truncating, signed); inputs parsed with `parseUnits` (`lib/forms.ts`); floats only for chart geometry, marked `float-ok`.*
- [x] **P6.4** Wallet: wagmi v2 + RainbowKit/ConnectKit (MetaMask, WalletConnect, injected); SIWE login; network detection + switch prompt; balances via multicall. *Done: wagmi 2 + RainbowKit 2 (injected always; WalletConnect/Coinbase when `VITE_WALLETCONNECT_PROJECT_ID` is set); SIWE via `viem/siwe` with the access token in memory and the refresh cookie restoring the session; unsupported-network prompt + switch; balances by multicall; executor discovered through `ExecutorFactory.executorsOf`.*
- [x] **P6.5** WS hook with reconnect + React Query cache updates. *Done: `WsClient` (backoff 0.5→30 s, resubscribe, ping, reconnect on token change) + `LiveProvider`: opportunity events patch the React Query cache in place, private channels invalidate trades/strategies/notifications.*

### 6B. Pages
- [x] **P6.6** **Overview** — portfolio balance, total volume, realized profit, # opportunities, success/failed trades, active strategies, recent txs. *Done: wallet + executor balances, volume and REALIZED profit (analytics totals, new `volumeUsd`), live opportunity count, success/failed, active strategies, recent transactions, system health.*
- [x] **P6.7** **Opportunities** — table with all columns from the prompt (pair, src/dst DEX, network, buy/sell price, size, gross, est. net, %, gas, slippage, liquidity, timestamp, status, risk), live updates, sorting, filters, age indicator & auto-expire. *Done: every column (pair, network, buy/sell DEX and price, size, liquidity = thinnest pool `minLiquidityUsd`, gross, est. net, %, gas, price impact, risk, age, status), server filters + client sort/search, live WS rows, age indicator and expiry greying.*
- [x] **P6.8** **Route Explorer** — graph visualization (React Flow) of token→token hops with DEX labels, per-hop amounts, fees, price impact, risk indicators, profit waterfall. *Done: React Flow ring graph with DEX/amount/fee labels, hop table (in/out/min-out/fee, explorer links), impact/risk/liquidity stats, profit waterfall from exact breakdown strings.*
- [x] **P6.9** **Trading Terminal** (spec: docs/ux/capital-modes.md) — network/token/amount/route selection, max slippage, min profit, funding mode (user-funded / flash loan) with explanation of required permissions, "Simulate" → show SIMULATED result, approval step (exact amount, unlimited only via explicit toggle + warning), "Execute" → tx progress stepper (sign → pending → confirmed/reverted) with explorer link. *Done: opportunity → amount/slippage/min profit (Zod) → funding cards with API reason codes → simulate with the user's executor → sign-review panel (min profit, deadline, worst case, disclaimer always visible; stale or demo can't sign) → exact approval (unlimited only behind a warning) → `/arbitrage/execute` → wallet signs `txRequest` → `PATCH /trades/:id` → receipt; stepper + explorer link driven by the tested `txReducer`.*
- [x] **P6.10** **Strategies** — create/edit wizard (pairs, DEXs, networks, min profit, max trade, max gas, max slippage, daily limit, mode), on-chain setup for automated mode (deploy executor, set operator limits), start/stop, emergency stop button, execution history. *Done: list + start/stop, emergency stop (user kill switch; on-chain pause in Settings), execution history, 4-step wizard (basics, funding & limits, authorization, review) that creates the executor if needed and signs `setOperator` with per-token limits and expiry after the three acknowledgements.*
- [x] **P6.11** **Transaction History** — hash, network, route, in/out, gas, fees, realized profit, status, timestamp; CSV export. *Done: TanStack table with hash/network/route/mode/in/out/gas/flash fee/REALIZED profit/status (trade view now carries route + realized amounts); formula-safe CSV export of exactly what is shown.*
- [x] **P6.12** **Analytics** — daily/weekly/monthly profit charts, success rate, gas spend, DEX & strategy performance, profit distribution histogram. *Done: profit/gas over time per period, success rate, volume, by-DEX and by-strategy bars, per-trade profit histogram; strategy filter.*
- [x] **P6.13** **Settings** — wallet, networks, custom RPC (stored client-side), execution defaults, risk limits, notifications, API keys. *Done: wallet/session, networks + client-side custom RPCs (localStorage), execution defaults, executor panel (pause/unpause, revoke operator, balances, withdraw, allowance revoke), notifications, API keys (shown once).*

**Tests:** Vitest + React Testing Library (components, forms with Zod validation), wagmi mock connector tests (connect, wrong network, reject signature), tx state machine tests, MSW for API integration tests.

**Commands**
```bash
pnpm --filter @arb/web dev
pnpm --filter @arb/web test
pnpm --filter @arb/web build && pnpm --filter @arb/web preview
```

**DoD:** all 8 pages functional against local API + fork; manual execution from UI succeeds on fork; demo data unmistakably labeled; Lighthouse accessibility ≥ 90. *Status: 8 pages against the local API; Lighthouse accessibility 100 on all 8 pages (signed-out); demo labeling tested. Manual execution: the full UI path (simulate → approve exactly → sign → receipt → attach) runs in `apps/web/src/test/terminal.test.tsx` through the wagmi mock connector and an in-memory JSON-RPC node; the same service path on a real mainnet fork is `apps/worker/test/fork/automated.fork.test.ts` › “manual”, which needs `FORK_RPC_URL` to run.*

---

## Phase 7 — Security, Testing & Hardening

**Goal:** prove correctness and safety end-to-end; fix everything found.

- [x] **P7.1** **E2E scenario** (Playwright + anvil fork + docker compose test stack) — the exact 11 steps from the prompt: *Done: `e2e/` (Playwright) on the **local DEX fixture chain 31338** instead of a mainnet fork: deterministic UniswapV2-style DEXes, flash lender and platform contracts from anvil's dev account, so it needs no external RPC and runs in CI. The real API, worker and dashboard run as processes; CI provides Postgres/Redis as service containers, which replace docker compose. All 11 steps: injected EIP-1193 wallet (anvil signs), SIWE, whale swap, detection, estimate, eth_call, executor + signature, receipt-checked `profit ≥ minProfit`, the revert variant (raised on-chain minimum + a front-runner inside every per-hop min-out → `InsufficientProfit`), REALIZED and REVERTED rows in History. CI job `e2e`.*
  1. Connect wallet (Playwright with injected test wallet / anvil account).
  2. Whale swap creates discrepancy between Uniswap V2 and SushiSwap.
  3. Engine detects & evaluates.
  4. Backend computes expected net profit.
  5. Simulation via `eth_call`.
  6. User authorizes in UI.
  7. Contract performs swaps.
  8. Contract verifies min profit.
  9. Assert success **and** a second variant that must revert atomically (raise `minProfit`).
  10. Backend records execution details.
  11. UI shows realized profit / revert status.
- [x] **P7.2** Security review against §18 checklist; threat model doc (`docs/security.md`) with STRIDE table. *Done: `docs/security.md`: assets and trust boundaries, STRIDE table, every §18 item with evidence, the 14 named threats with mitigations and residual risk, findings F1–F13 (all fixed, no open high/medium), accepted dependency advisories. Deployment requirements (multisig owner, KMS, external audit) are tracked for Phase 8.*
- [x] **P7.3** Foundry invariant & fuzz campaigns (≥ 10k runs) in CI nightly. *Done: `.github/workflows/nightly.yml` (`FOUNDRY_PROFILE=nightly`, new fuzz seed each night): fuzz 20,000 runs per test, invariants 10,000 runs × depth 64. A local run passed in 11.3 min (`invariant_startTokenNeverDecreases`: 10,000 runs, 640,000 calls, 0 reverts).*
- [x] **P7.4** MEV review: min-out per hop, tight deadlines (≤ 2 blocks), private relay default, profit threshold covers expected bribe/priority fee. Document that MEV risk is **reduced, not eliminated**. *Done: per-hop min-out; deadlines from chain time (2 blocks for the operator, + 60 s signing window for a wallet, shown before signing); staging/production refuse automated trades on public-mempool chains without `PRIVATE_RELAY_URL_<id>` (`ALLOW_PUBLIC_MEMPOOL` to override); the profit model deducts the priority fee used in the tx, and the on-chain floor adds gas to the user's/strategy's net minimum, which the Terminal now enforces on-chain. `docs/security.md` §5 states that MEV risk is reduced, not eliminated.*
- [x] **P7.5** Backend security: dependency audit (`pnpm audit`, Dependabot), secrets scan (gitleaks in CI), CORS, Helmet headers, JWT rotation, SSRF guard on custom RPC URLs, SQL injection impossible via Prisma (no raw queries without params). *Done: CI: `pnpm audit --prod --audit-level high` (3 browser-only WalletConnect advisories documented in `auditConfig`), gitleaks over the full history, Dependabot. API: strict CSP, CORS allowlist test, JWT signing-key rotation (`JWT_SECRET_PREVIOUS`, runbook), configurable rate limits. Golden rule 7 forbids string-built SQL outside tests and code-injection sinks. No SSRF surface: user RPC URLs never reach the server.*
- [x] **P7.6** Failure drills: kill RPC mid-cycle, kill worker with pending tx, Redis restart, Postgres failover → verify recovery. *Done: `e2e/src/drills.ts` + `docs/failure-drills.md`: RPC outage (recovered 1.1 s), worker SIGKILL with a pending tx (settled 2.5 s after restart), Redis restart (5.1 s), Postgres restart (0.84 s). The drills found 7 recovery problems; all are fixed and tested (half-open RPC breaker, fail-open rate limiting, 503 `DATABASE_UNAVAILABLE`, engine retry with commit-on-success, faster cold-start detection, …).*
- [x] **P7.7** Gas optimization pass on contracts (custom errors, calldata packing, unchecked loops where safe) — re-run all tests. *Done: calldata hop loop, one allowlist read per hop, route encoded once on the flash path: about −1.8k gas per flash-funded trade and −0.3k to −0.5k per wallet/executor trade (`docs/performance.md`). Security-weakening options considered and rejected. All suites re-run, `.gas-snapshot` regenerated.*
- [x] **P7.8** Load test API/WS (k6): 500 WS clients, 100 req/s. *Done: `e2e/load/api-ws.k6.js` + `pnpm --filter @arb/e2e load`: 500 concurrent WS clients (with live opportunity events) + 100 HTTP req/s, 0 failures, p95 23.9 ms, WS connect p95 5.9 ms (`docs/load-test.md`).*

**DoD:** E2E green in CI; no open high/medium findings; failure drills documented with results; `docs/security.md` complete. *Met: CI job `e2e` green on the fixture chain; findings F1–F13 all fixed; `docs/failure-drills.md` with measured recovery; `docs/security.md`, `docs/load-test.md`.*

---

## Phase 8 — Deployment & Operations

**Goal:** reproducible environments and a documented path from testnet to production.

- [ ] **P8.1** Multi-stage Dockerfiles (`infra/docker/{web,api,worker}.Dockerfile`), non-root user, healthcheck, small images (web served by nginx).
- [ ] **P8.2** Compose files: `docker-compose.yml` (prod-like), `.dev.yml` (hot reload + anvil), `.test.yml` (CI E2E).
- [ ] **P8.3** Environments: `development`, `test`, `staging` (testnet), `production` — separate env files/secret stores, separate databases, separate operator keys.
- [ ] **P8.4** Monitoring: Prometheus metrics (opps/block, sim latency, RPC errors per endpoint, tx success rate, PnL, queue depth), Grafana dashboards, alerts (RPC down, revert streak, operator balance low, kill switch triggered).
- [ ] **P8.5** Logging: pino JSON → Loki/ELK; correlation by `requestId` / `opportunityId` / `txHash`.
- [ ] **P8.6** CI/CD (`.github/workflows`):
  - `ci.yml` (every PR): lint, typecheck, unit, contracts, prisma, build images.
  - `e2e.yml`: compose test stack + Playwright.
  - `contracts.yml`: forge fuzz nightly, slither.
  - `deploy.yml`: on tag → build & push images → migrate DB → deploy staging; manual approval for prod.
- [ ] **P8.7** Testnet deployment (Sepolia / Base Sepolia / Arbitrum Sepolia) 🌐📜: deploy contracts, verify on explorer, update config `deployments`, run smoke tests. Note: testnet liquidity is thin — create own pools for demos.
- [ ] **P8.8** Docs: `setup.md`, `deployment.md`, `runbook.md` (kill switch, key rotation, pausing contracts, incident response), `api.md` (from OpenAPI), example strategy (`docs/examples/usdc-weth-v2-v3.json`).
- [ ] **P8.9** Production readiness gate: external audit done, bug bounty considered, limits set conservatively, mainnet deployment by multisig owner.

**Commands**
```bash
docker compose -f infra/compose/docker-compose.yml build
docker compose -f infra/compose/docker-compose.yml up -d
docker compose exec api pnpm --filter @arb/db prisma migrate deploy
pnpm --filter contracts hardhat run scripts/deploy/deploy.ts --network sepolia
pnpm --filter contracts hardhat verify --network sepolia <address> <args>
```

**DoD:** staging running on testnet with contracts verified; one-command local stack; runbook reviewed.

---

## 15. Database Schema Reference

Prisma conventions: `id String @id @default(uuid()) @db.Uuid`, `createdAt/updatedAt`, raw token amounts `Decimal @db.Decimal(78, 0)`, USD `Decimal @db.Decimal(38, 18)`, addresses stored lowercase `@db.VarChar(42)`.

| Model | Key fields | Constraints / indexes |
|---|---|---|
| **User** | id, role, createdAt | — |
| **Wallet** | id, userId, address, chainFamily, isPrimary, lastLoginAt | unique(address) |
| **Network** | id (= chainId Int), name, nativeSymbol, isActive, config Json | — |
| **Token** | id, networkId, address, symbol, decimals, isAllowlisted, riskFlags Json | unique(networkId,address) |
| **Dex** | id, networkId, key, type (enum), factory, router, isActive | unique(networkId,key) |
| **Pool** | id, dexId, networkId, address, token0Id, token1Id, feeBps, poolType (enum), isValidated, createdBlock | unique(networkId,address); idx(token0Id,token1Id) |
| **PoolSnapshot** | id, poolId, blockNumber BigInt, reserve0, reserve1, sqrtPriceX96, liquidity, tick, liquidityUsd, ts | idx(poolId, blockNumber desc) — consider TimescaleDB/partitioning |
| **ArbitrageOpportunity** | id, networkId, type (SIMPLE/TRIANGULAR/MULTI_HOP), startTokenId, amountIn, expectedOut, grossProfit, gasCostNative, gasCostUsd, flashLoanFee, netProfit, netProfitUsd, profitBps, slippageBps, priceImpactBps, riskScore, breakdown Json, blockNumber, status (enum), resultKind, isDemo, detectedAt, expiresAt | idx(networkId,status,netProfitUsd desc); idx(detectedAt) |
| **ArbitrageRoute** | id, opportunityId, hopIndex, poolId, dexId, tokenInId, tokenOutId, amountIn, expectedOut, minOut, feeBps | unique(opportunityId,hopIndex) |
| **TradingStrategy** | id, userId, name, mode (MANUAL/SEMI_AUTO/AUTOMATED), status (ACTIVE/PAUSED/STOPPED), executorAddress | idx(userId,status) |
| **StrategyConfiguration** | id, strategyId, version, minNetProfitUsd, maxTradeSize, maxGasPriceGwei, maxGasSpendDaily, maxSlippageBps, dailySpendLimit, allowedTokens[], allowedDexes[], allowedNetworks[], useFlashLoan, isCurrent | unique(strategyId,version) — immutable versions for audit |
| **TradeExecution** | id, userId, strategyId?, opportunityId, mode, fundingMode, status (PENDING_SIGNATURE/SUBMITTED/CONFIRMED/REVERTED/DROPPED/FAILED), simulatedOut, simulatedProfit, errorReason | idx(userId,createdAt) |
| **Transaction** | id, executionId, networkId, hash, from, to, nonce, gasLimit, gasUsed, effectiveGasPrice, l1Fee, blockNumber, status, submittedVia (PUBLIC/PRIVATE) | **unique(networkId,hash)** |
| **TransactionLog** | id, transactionId, logIndex, eventName, decoded Json | unique(transactionId,logIndex) |
| **GasEstimate** | id, networkId, baseFee, priorityFee, l1FeeEstimate, blockNumber, ts | idx(networkId,ts) |
| **ProfitRecord** | id, executionId, resultKind (REALIZED), amountIn, amountOut, gasCostNative, gasCostUsd, flashLoanFee, netProfit, netProfitUsd, priceSource, recordedAt | unique(executionId) |
| **Notification** | id, userId, type, payload Json, readAt | idx(userId,readAt) |
| **ApiKey** | id, userId, keyHash, prefix, scopes[], lastUsedAt, revokedAt | unique(keyHash) |
| **AuditLog** | id, actorUserId?, actorType (USER/SYSTEM/ADMIN), action, entity, entityId, before Json, after Json, ip, requestId, ts | idx(entity,entityId); idx(ts) |

---

## 16. API & WebSocket Reference

All under `/api/v1`, JSON, bigint amounts as **decimal strings**, errors `{ error: { code, message, requestId } }`.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/health` | none | PG, Redis, RPC per chain, worker heartbeats |
| GET | `/auth/nonce` · POST `/auth/verify` · POST `/auth/refresh` · POST `/auth/logout` | none/JWT | SIWE |
| GET | `/networks` `/dexs` `/tokens` `/pools` | optional | filters `?chainId=&dex=&token=` + cursor pagination |
| GET | `/opportunities` | optional | `?chainId&minProfitUsd&type&status&sort&cursor`; `isDemo` flag in each item |
| GET | `/opportunities/:id` | optional | full route + profit breakdown |
| POST | `/opportunities/:id/simulate` | JWT | `{ amountIn?, fundingMode, maxSlippageBps }` → SIMULATED + tx request + `fundingOptions[]` (availability, reason code, flash fee, gas overhead; see docs/ux/capital-modes.md §7) |
| POST | `/arbitrage/execute` | JWT | `{ opportunityId, mode, fundingMode, strategyId? }` |
| GET / PATCH | `/trades`, `/trades/:id` | JWT | PATCH to attach `txHash` after user signs |
| POST / GET | `/strategies` | JWT | |
| PATCH | `/strategies/:id` | JWT | creates new config version |
| POST | `/strategies/:id/start` · `/strategies/:id/stop` | JWT | stop is always allowed (emergency) |
| GET | `/analytics?period=day|week|month&strategyId=` | JWT | |
| POST / DELETE | `/api-keys` | JWT | key shown once |
| * | `/admin/*` | ADMIN | allowlists, global kill switch |

**WebSocket `/ws`** — client sends `{ "op": "subscribe", "channel": "opportunities:1" }`.

| Channel | Event | Payload |
|---|---|---|
| `opportunities:{chainId}` | `opportunity.new` / `.update` / `.expired` | opportunity summary |
| `executions:{userId}` | `execution.update` | status, txHash, realized profit |
| `strategies:{userId}` | `strategy.status` | ACTIVE/PAUSED/STOPPED + reason (e.g. circuit breaker) |
| `strategies:{userId}` | `strategy.proposal` | semi-auto: pre-simulated trade awaiting user signature, with expiry block |
| `system` | `kill_switch`, `rpc_degraded` | — |

---

## 17. Testing Matrix

| Layer | Tool | Must cover | Phase |
|---|---|---|---|
| AMM math | Vitest + fast-check | V2/V3 exactness vs. reference vectors, properties | 2 |
| Adapters | Vitest on anvil fork | discovery, state fetch, quote == on-chain | 2 |
| Engine | Vitest | graph, cycles, optimizer, profit calc, risk, staleness | 3 |
| Contracts unit | Hardhat + chai | all functions, reverts, events, roles, pause, rescue | 4 |
| Contracts fuzz/invariant | Foundry | math parity, "never lose funds" invariant | 4, 7 |
| Contracts fork | Foundry/Hardhat fork | real DEXs, Aave & Balancer flash loans | 4 |
| Contracts security | Foundry | reentrancy, fake callbacks, malicious tokens/adapters, approvals | 4 |
| API | fastify.inject + Testcontainers | auth, validation, rate limits, errors | 5 |
| DB | Testcontainers Postgres | migrations, constraints, repositories | 1, 5 |
| WS | ws client tests | auth, subscribe, fan-out, reconnect | 5 |
| Workers | Vitest + Redis container | retries, recovery, idempotency, RPC failure | 5 |
| Frontend | Vitest + RTL + MSW | components, forms, wallet states, tx states | 6 |
| E2E | Playwright + compose + anvil | the 11-step scenario (success + revert) | 7 |
| Load | k6 | API & WS throughput | 7 |

Coverage targets: contracts ≥ 95%, engine/math ≥ 90%, API ≥ 80%, web ≥ 70%.

---

## 18. Security Checklist

**Contracts**
- [ ] OpenZeppelin `SafeERC20`, `ReentrancyGuard`, `Pausable`, `AccessControl`/`Ownable2Step`
- [ ] No arbitrary external call / delegatecall
- [ ] Token & adapter allowlists; pools validated against canonical factory (CREATE2)
- [ ] Per-hop min-out, global min-profit, deadline
- [ ] Balance-delta accounting (handles fee-on-transfer; or reject such tokens)
- [ ] Exact approvals, reset to 0 after use; unlimited approval only with explicit user opt-in + warning
- [ ] Flash-loan callbacks: verify `msg.sender` provider **and** initiator / in-flight flag
- [ ] V3 swap callback: verify pool from factory
- [ ] Rescue functions owner-only, evented
- [ ] Owner = multisig in production; guardian can pause only
- [ ] Operator limits enforced on-chain (trade size, daily cap, expiry)

**Off-chain**
- [ ] Never request/store private keys or seed phrases of users
- [ ] Operator key in KMS/HSM, per-environment, rotation runbook
- [ ] SIWE nonce single-use, domain & chainId checks
- [ ] API keys hashed, scoped, revocable
- [ ] Rate limiting, CORS, Helmet, input validation (Zod) everywhere
- [ ] Secrets only via env/secret manager; gitleaks in CI
- [ ] RPC: multiple providers, lag/consistency check, SSRF guard on user RPC URLs
- [ ] Prices: on-chain sources for execution decisions; off-chain price only for USD display; staleness limits
- [ ] Re-simulate immediately before every execution; never execute from stale opportunity
- [ ] Private submission where supported (documented as risk reduction, not elimination)
- [ ] Audit log for all state-changing actions; kill switch (global + per user)
- [ ] Circuit breaker after N consecutive reverts / unexpected losses

**Threats to explicitly document mitigations for:** sandwich, front-running, MEV extraction, malicious tokens, fake pools, liquidity manipulation, oracle manipulation, stale prices, RPC inconsistency, reentrancy, unauthorized calls, approval exploits, replay (SIWE nonces, tx nonces, chainId), profit-estimation errors.

---

## 19. Milestones & Timeline

Estimates for 1 full-stack dev + part-time Solidity reviewer. Adjust to your team.

| Milestone | Phases | Est. | Demo-able outcome |
|---|---|---|---|
| M0 Skeleton | 0, 1 | 1 week | All services boot in Docker, schema migrated |
| M1 Live prices | 2 | 1.5–2 weeks | Live pools & quotes for UniV2/Sushi/UniV3 on fork |
| M2 Engine | 3 | 2 weeks | Engine detects manufactured arb with exact profit |
| M3 Contracts | 4 | 2–3 weeks | Atomic arb + flash loan on fork, full test suite |
| M4 Backend | 5 | 2 weeks | API/WS + manual & automated execution on fork |
| M5 Frontend | 6 | 2–3 weeks | Full dashboard, execute from UI |
| M6 Hardening | 7 | 1.5 weeks | E2E green, security review done |
| M7 Staging | 8 | 1 week | Testnet staging + CI/CD + runbooks |
| **Total** | | **~13–16 weeks** | |

**Fast path for a sales demo (≈ 3–4 weeks):** Phase 1 → Phase 2 (V2 only) → Phase 3 (simple arb only) → Phase 4 (executor + V2 adapter, no flash loans) → minimal API → Opportunities + Terminal pages → run everything on anvil fork with `DEMO_MODE=true` banner.

---

## 20. Risk Register & Known Limitations

| Risk | Impact | Mitigation |
|---|---|---|
| Real arbitrage is highly competitive (MEV bots, builders) | Few/no profitable opps on mainnet | Set expectations; focus on L2s, long-tail pairs; demo on fork with manufactured discrepancies (labeled) |
| Estimated profit ≠ realized | User losses on gas for reverted txs | Re-simulate before send, min-profit on-chain, private relay, circuit breaker |
| Operator key compromise | Loss bounded by on-chain limits | KMS, limits, expiry, user can revoke/pause |
| Smart-contract bug | Loss of funds | Tests, fuzzing, slither, **external audit before mainnet** |
| RPC outages / inconsistency | Missed or wrong opps | RPC pool with failover + block pinning |
| V3 tick data incompleteness | Mis-quotes for big trades | Fetch wider tick windows, verify with QuoterV2 |
| Regulatory / compliance | Legal exposure | Get legal review before offering automated trading to third parties |
| Cross-chain arbitrage | Not atomic | Explicitly **out of scope** for v1 |

---

### Next step

Start **Phase 0** → then **Phase 1**. When ready, ask: *"Implement Phase 1 from BUILD_PLAN.md"* and work through the checkboxes in order.
