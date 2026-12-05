# System Architecture

> This expands [BUILD_PLAN.md §3](../BUILD_PLAN.md#3-system-architecture--diagrams) (task **P0.7**).
> The decisions behind it are in [docs/adr/](adr/README.md) and the requirement IDs in [docs/requirements.md](requirements.md).
> Diagrams are Mermaid, so GitHub renders them inline. Run `./scripts/render-diagrams.sh` to export them as SVGs to `docs/diagrams/` for slides.

**Contents**

- [3.1 Component architecture](#31-component-architecture)
  - [D0 High-level overview](#d0--high-level-overview)
  - [D1 Component diagram](#d1--component-diagram)
  - [Component catalogue](#component-catalogue)
  - [Communication channels](#communication-channels)
  - [Redis keyspace and pub/sub channels](#redis-keyspace-and-pubsub-channels)
  - [D2 Trust boundaries](#d2--trust-boundaries)
  - [D3 Package dependency layers](#d3--package-dependency-layers)
- [3.2 Opportunity → execution flow (manual / semi-auto)](#32-opportunity--execution-flow-manual--semi-auto)
  - [D4 Per-block detection pipeline](#d4--per-block-detection-pipeline)
  - [D5 Manual execution](#d5--manual-execution)
  - [D6 Semi-automated authorization](#d6--semi-automated-authorization)
  - [Step-by-step failure handling](#step-by-step-failure-handling)
  - [D7 Opportunity lifecycle](#d7--opportunity-lifecycle)
  - [D8 Trade execution lifecycle](#d8--trade-execution-lifecycle)
- [3.3 Automated mode flow](#33-automated-mode-flow)
  - [D9 Onboarding: executor and operator setup](#d9--onboarding-executor-and-operator-setup)
  - [D10 Unattended execution loop](#d10--unattended-execution-loop)
  - [Where each limit is enforced](#where-each-limit-is-enforced)
  - [D11 Emergency stop ladder](#d11--emergency-stop-ladder)
- [3.4 Capital modes](#34-capital-modes)
- [3.5 Latency budget](#35-latency-budget)
- [3.6 Contract interface glossary](#36-contract-interface-glossary)

---

## 3.1 Component architecture

### Deployable units

| Unit | Runtime | Scales | Contains |
|---|---|---|---|
| `web` | static files served by nginx | CDN / N replicas | React dashboard |
| `api` | Node.js (Fastify) | N replicas (stateless) | REST, WebSocket gateway, auth, simulation on demand |
| `worker` | Node.js (BullMQ) | one process per queue type, N for some | indexer, price monitor, engine, execution, tx tracker |
| `postgres` | PostgreSQL 16 | primary + replica (prod) | system of record |
| `redis` | Redis 7 (AOF on) | single / sentinel (prod) | hot pool state, queues, pub/sub, locks, counters |
| contracts | EVM | per network | `ExecutorFactory`, `ArbExecutor` (per user), adapters, flash-loan modules |
| `anvil` | Foundry | dev/test only | mainnet fork pinned to a block |

### D0 — High-level overview

The one-slide version. D1 below is the detailed engineering view.

<!-- diagram: d0-overview -->
```mermaid
flowchart LR
  U(["Trader"]) --> FE["Web dashboard"]
  FE <--> API["Platform API<br/>auth · opportunities · simulation"]
  FE -- "user signs" --> WAL[("Own wallet")]
  API <--> BRAIN["Arbitrage engine<br/>watches prices on every block<br/>finds and sizes profitable routes"]
  BRAIN <--> DB[("Database + cache")]
  BRAIN -- "reads pools" --> CHAIN
  WAL -- "transaction" --> CHAIN
  BOT["Automated executor<br/>only within user-set on-chain limits"] -- "transaction" --> CHAIN
  BRAIN --> BOT
  subgraph CHAIN["Blockchain"]
    C["Our arbitrage contract<br/>all-or-nothing execution"] --> D[("DEXs<br/>Uniswap · SushiSwap")]
    C --> L[("Flash-loan providers<br/>Balancer · Aave")]
  end
```

### D1 — Component diagram

<!-- diagram: d1-component -->
```mermaid
flowchart TB
  %% ---------- Client ----------
  subgraph CLIENT["Client (untrusted)"]
    direction TB
    FE["Web dashboard<br/>React · wagmi · React Query"]
    WAL[("User wallet<br/>MetaMask · WalletConnect")]
  end

  %% ---------- API ----------
  subgraph APIU["api (stateless, N replicas)"]
    direction TB
    AUTH["Auth<br/>SIWE · JWT · API keys"]
    REST["REST v1 + OpenAPI"]
    WSG["WebSocket gateway"]
    SIM["Simulation service<br/>eth_call · estimateGas"]
    RISK1["Risk checks<br/>(request time)"]
    ADM["Admin<br/>allowlists · kill switch"]
  end

  %% ---------- Workers ----------
  subgraph WRK["worker (BullMQ queues)"]
    direction TB
    IDX["Pool indexer<br/>discovery · validation"]
    PM["Price monitor<br/>newHeads · multicall"]
    ENG["Arbitrage engine<br/>graph · exact sim · rank"]
    EXE["Execution service<br/>automated strategies"]
    TRK["Tx tracker<br/>receipts · realized PnL"]
    NOT["Notifier"]
  end

  %% ---------- Shared libs ----------
  subgraph LIB["shared packages (in-process)"]
    direction TB
    CFG["@arb/config<br/>network registry"]
    CHN["@arb/chain<br/>RPC pool · gas oracle · relay"]
    ADP["@arb/dex-adapters<br/>+ @arb/amm-math"]
  end

  %% ---------- Data ----------
  subgraph DATA["data"]
    direction TB
    PG[("PostgreSQL<br/>Prisma")]
    RD[("Redis<br/>state · queues · pub/sub")]
  end

  %% ---------- Secrets ----------
  KMS[["KMS / secret manager<br/>operator key · JWT secret"]]

  %% ---------- Chain ----------
  subgraph CHAIN["EVM network (per chain)"]
    direction TB
    RPC["RPC providers<br/>primary · fallback"]
    PRIV["Private relay / sequencer"]
    FAC["ExecutorFactory"]
    EXC["ArbExecutor<br/>(owned by user)"]
    ADC["DEX adapters"]
    FLM["Flash-loan modules"]
    POOLS[("DEX pools<br/>UniV2 · Sushi · UniV3")]
    LEND[("Balancer Vault · Aave V3")]
  end

  FE -- "REST (JWT)" --> REST
  FE <-- "WS events" --> WSG
  FE -- "sign request" --> WAL
  WAL -- "signed tx" --> RPC
  REST --> AUTH
  REST --> SIM
  REST --> RISK1
  REST --> PG
  SIM --> CHN
  WSG <-- "sub" --> RD
  ADM --> PG

  IDX --> ADP
  PM --> ADP
  ADP --> CHN
  CHN --> RPC
  IDX --> PG
  PM -- "pool state" --> RD
  RD -- "changed pools" --> ENG
  ENG -- "opportunities" --> PG
  ENG -- "publish" --> RD
  RD -- "matching opps" --> EXE
  EXE -- "sign (operator)" --> KMS
  EXE --> CHN
  CHN -- "private submit" --> PRIV
  TRK --> CHN
  TRK --> PG
  TRK -- "execution events" --> RD
  NOT --> RD
  CFG -.-> CHN
  CFG -.-> ADP

  RPC --> EXC
  PRIV --> EXC
  FAC -- "deploys" --> EXC
  EXC --> ADC
  EXC --> FLM
  ADC --> POOLS
  FLM --> LEND
```

### Component catalogue

| Component | Unit | Responsibility | Reads | Writes | Requirements |
|---|---|---|---|---|---|
| Web dashboard | web | 8 pages, wallet connect, sign txs, show ESTIMATED / SIMULATED / REALIZED / DEMO | REST, WS | — (wallet sends txs) | REQ-FE-*, REQ-WAL-* |
| Auth | api | SIWE nonce + verify, JWT issue/refresh, API-key auth, RBAC | Redis (nonces), PG | PG (wallets, audit) | REQ-API-02, REQ-WAL-04 |
| REST v1 | api | Endpoints in BUILD_PLAN §16, Zod validation, rate limits | PG, Redis | PG | REQ-API-01..04 |
| WebSocket gateway | api | Authenticated subscriptions; fan-out from Redis pub/sub | Redis | — | REQ-API-05, REQ-BE-04 |
| Simulation service | api (+ worker) | Re-quotes at the latest block and runs `eth_call` on the executor calldata; returns a SIMULATED result and a ready-to-sign tx | RPC, Redis | PG (`TradeExecution.simulated*`) | REQ-OPP-05, REQ-SEC-09 |
| Risk checks | api + worker | Strategy limits, kill switches, circuit breaker | PG, Redis | Redis counters | REQ-MOD-04, REQ-MOD-05 |
| Pool indexer | worker | Discovers pools via factories; validates them (canonical factory, token safety, min liquidity) | RPC, config | PG `Pool`, `Token.riskFlags` | REQ-DEX-06, REQ-SEC-04 |
| Price monitor | worker | Per block: multicall pool state pinned to one block number; event-driven refresh | RPC | Redis `pool:state:*`, PG `PoolSnapshot` | REQ-OPP-04, REQ-SEC-06 |
| Arbitrage engine | worker | Graph, candidate search, exact bigint sim, sizing, profit + risk, ranking | Redis | PG opportunity + route, Redis pub | REQ-OPP-*, REQ-PRF-*, REQ-ENG-* |
| Execution service | worker | Automated strategies: match → re-simulate → risk → sign with operator key → submit | Redis, PG, KMS | PG execution + tx | REQ-MOD-03, ADR-010 |
| Tx tracker | worker | Receipts, replacements/drops, confirmations, decodes events/reverts, realized PnL | RPC | PG tx, logs, profit records; Redis pub | REQ-BE-03, REQ-PRF-03 |
| Notifier | worker | In-app notifications (later email/Telegram) | Redis | PG `Notification` | REQ-BE-01 |
| `@arb/chain` | library | RPC pool with failover and lag check, multicall, gas oracle (incl. L1 data fee), private relay client | config, env | — | REQ-BE-05, ADR-013 |
| `@arb/dex-adapters` + `@arb/amm-math` | library | `IDexAdapter` implementations and exact AMM math | RPC via chain | — | REQ-DEX-*, ADR-007 |
| ExecutorFactory | contract | Deploys a per-user `ArbExecutor` (owner = user) | — | — | ADR-010 |
| ArbExecutor | contract | Atomic route execution, min-out / min-profit / deadline, operator limits, pause, rescue | — | — | REQ-CON-* |
| DEX adapters | contract | Stateless swap against a canonical-factory pool; callback authentication | — | — | ADR-008 |
| Flash-loan modules | contract | Balancer / Aave borrow → callback → repay; callback authentication | — | — | REQ-FL-* |

### Communication channels

| From → To | Protocol | Sync? | Payload | Notes |
|---|---|---|---|---|
| web → api | HTTPS REST | sync | JSON, bigint as decimal strings | JWT bearer; rate-limited |
| web ↔ api | WSS | async | `{op, channel}` / `{event, data}` | JWT on connect; heartbeat 20 s |
| web → wallet → RPC | EIP-1193 | sync | unsigned tx → signed tx | the backend never signs for users |
| api/worker → RPC | HTTPS JSON-RPC / WSS `eth_subscribe` | both | calls pinned to `blockNumber` | failover + lag rejection |
| worker → private relay | HTTPS | sync | signed raw tx | Ethereum only; L2s use the sequencer |
| workers ↔ workers | BullMQ (Redis) | async | job ids + small payloads | idempotent `jobId` |
| engine → api replicas | Redis pub/sub | async | opportunity summary | fan-out to WS clients |
| api/worker → Postgres | TCP (Prisma) | sync | — | system of record |
| execution → KMS | HTTPS (SDK) | sync | digest to sign | the key never leaves the KMS in prod |

### Redis keyspace and pub/sub channels

| Key / channel | Type | TTL | Writer → Reader |
|---|---|---|---|
| `pool:state:{chainId}:{pool}` | hash (bigint strings + `block`) | 5 min | price monitor → engine, simulation |
| `pools:changed:{chainId}:{block}` | set | 2 min | price monitor → engine |
| `block:latest:{chainId}` | string | — | price monitor → all |
| `opp:{id}` | hash (hot copy) | until expiry | engine → api, execution |
| `ch:opportunities:{chainId}` | pub/sub | — | engine → api WS |
| `ch:executions:{userId}` | pub/sub | — | tx tracker, execution → api WS |
| `ch:strategies:{userId}` | pub/sub | — | execution, api → api WS |
| `ch:system` | pub/sub | — | admin, circuit breaker → api WS |
| `siwe:nonce:{nonce}` | string | 10 min | auth (single use, deleted on verify) |
| `spend:{strategyId}:{yyyymmdd}` | counter (base units) | 48 h | risk (atomic `INCRBY` with Lua check) |
| `lock:nonce:{chainId}:{operator}` | lock | 30 s | execution (one in-flight nonce allocation) |
| `killswitch:global`, `killswitch:user:{id}` | flag | — | admin / user → risk |
| `bull:*` | BullMQ internals | — | — |

### D2 — Trust boundaries

Data crossing a boundary is validated on the receiving side.

<!-- diagram: d2-trust-boundaries -->
```mermaid
flowchart TB
  subgraph Z0["Zone 0 · Untrusted"]
    B["Browser / API clients"]
    UR["User-supplied RPC URLs"]
    TOK["Arbitrary ERC-20s and pools"]
  end
  subgraph Z1["Zone 1 · Platform services"]
    A["api"]
    W["workers"]
    D[("Postgres / Redis<br/>private network only")]
  end
  subgraph Z2["Zone 2 · Secrets"]
    K[["KMS: operator key, JWT secret, RPC keys"]]
  end
  subgraph Z3["Zone 3 · On-chain (adversarial, public)"]
    C["Our contracts"]
    X["Third-party DEXs, lenders, MEV searchers"]
  end

  B -- "Zod validation · JWT · rate limit · CORS" --> A
  UR -- "SSRF guard · used client-side only" --> B
  TOK -- "factory check · token safety · allowlist" --> W
  A --> D
  W --> D
  W -- "sign digest only" --> K
  W -- "signed tx" --> C
  B -- "user-signed tx" --> C
  C -- "allowlisted adapters · min-out · min-profit · callback auth" --> X
```

| Boundary | Main threats | Controls |
|---|---|---|
| Z0 → Z1 | injection, auth bypass, abuse, replay | Zod, SIWE nonces, short JWT, rate limits, audit log |
| Z0 tokens/pools → Z1 | fake pools, fee-on-transfer, honeypots | canonical-factory CREATE2 check, token safety sim, allowlist (P2.11, P2.12) |
| Z1 → Z2 | key exfiltration | sign-only API, per-env keys, IAM least privilege, rotation runbook |
| Z1 → Z3 | stale/wrong data → bad tx | block pinning, re-simulation, on-chain min-profit (Rule 2, Rule 5) |
| Z3 internal | reentrancy, malicious callbacks, MEV | ReentrancyGuard, callback sender checks, private relay, tight deadlines |

### D3 — Package dependency layers

Arrows point to dependencies. Lower layers must not import higher ones; ESLint `import/no-restricted-paths` enforces this from P0.4.

<!-- diagram: d3-package-layers -->
```mermaid
flowchart BT
  shared["@arb/shared<br/>enums · zod DTOs · bigint utils"]
  config["@arb/config<br/>network registry · env"]
  amm["@arb/amm-math<br/>pure bigint AMM math"]
  chain["@arb/chain<br/>viem clients · RPC pool · gas"]
  db["@arb/db<br/>prisma · repositories"]
  sdk["@arb/contracts-sdk<br/>ABIs · addresses"]
  adapters["@arb/dex-adapters"]
  engine["@arb/engine"]
  api["apps/api"]
  worker["apps/worker"]
  web["apps/web"]

  config --> shared
  amm --> shared
  chain --> config
  db --> shared
  sdk --> shared
  adapters --> amm
  adapters --> chain
  adapters --> sdk
  engine --> adapters
  api --> engine
  api --> db
  worker --> engine
  worker --> db
  web --> shared
  web --> sdk
```

`apps/web` depends only on `shared` and `contracts-sdk`, never on `db`, `chain` or `engine`, so no server code reaches the browser bundle.

---

## 3.2 Opportunity → execution flow (manual / semi-auto)

### D4 — Per-block detection pipeline

Runs continuously per network, regardless of execution mode.

<!-- diagram: d4-detection-pipeline -->
```mermaid
sequenceDiagram
  autonumber
  participant RPC as RPC pool
  participant PM as Price monitor
  participant RD as Redis
  participant ENG as Engine
  participant PG as Postgres
  participant API as API (WS)
  participant FE as Dashboard

  RPC-->>PM: newHeads (block N)
  PM->>RPC: multicall state of active pools at block N
  Note over PM,RPC: every endpoint must be at block N or newer, lagging ones are skipped
  PM->>RD: write pool:state:* and pools:changed:N
  PM->>RD: enqueue engine job (chainId, N)
  RD->>ENG: job
  ENG->>RD: read changed pools and affected cycles
  ENG->>ENG: stage 1 candidate search (log weights, ranking only)
  ENG->>ENG: stage 2 exact bigint sim and trade-size optimisation
  ENG->>ENG: profit breakdown, gas in start token, risk score
  alt net profit above threshold
    ENG->>PG: insert opportunity + route hops (ESTIMATED, block N)
    ENG->>RD: publish ch:opportunities:chainId
    RD-->>API: message
    API-->>FE: opportunity.new
  else not profitable
    ENG->>ENG: discard (counted in metrics only)
  end
  ENG->>PG: mark opportunities older than maxAgeBlocks EXPIRED
  API-->>FE: opportunity.expired
```

### D5 — Manual execution

The user picks an opportunity and signs the transaction. The backend never signs for the user.

<!-- diagram: d5-manual-execution -->
```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant FE as Dashboard
  participant W as Wallet
  participant API as API
  participant RPC as RPC
  participant C as ArbExecutor
  participant TRK as Tx tracker

  U->>FE: connect wallet
  FE->>API: GET /auth/nonce
  FE->>W: sign SIWE message
  W-->>FE: signature
  FE->>API: POST /auth/verify
  API-->>FE: access JWT and refresh cookie

  U->>FE: open opportunity, click Simulate
  FE->>API: POST /opportunities/id/simulate (fundingMode, maxSlippageBps)
  API->>RPC: re-read pool state at latest block
  API->>API: exact re-quote, minOut per hop, minProfit, deadline
  API->>RPC: eth_call executeArb from user address
  alt simulation reverts or profit below minimum
    API-->>FE: SIMULATED failure with decoded reason
  else ok
    API-->>FE: SIMULATED result and unsigned tx request
  end

  U->>FE: click Execute
  FE->>API: POST /arbitrage/execute (mode MANUAL)
  API-->>FE: executionId (PENDING_SIGNATURE)
  opt fundingMode USER and allowance too low
    FE->>W: approve exact amountIn for executor
    W->>RPC: approve tx
  end
  FE->>W: sign executeArb tx
  W->>RPC: send (private RPC if the wallet is set up for it)
  FE->>API: PATCH /trades/executionId (txHash)
  API-->>FE: SUBMITTED

  RPC->>C: executeArb(route, amountIn, minProfit, deadline, mode)
  alt all checks pass
    C-->>RPC: success, ArbExecuted event
  else any check fails
    C-->>RPC: revert, no state change (gas still spent)
  end

  TRK->>RPC: poll receipt and confirmations
  TRK->>TRK: decode event or revert, gas used x effective price
  TRK->>API: publish execution.update (REALIZED or REVERTED)
  API-->>FE: execution.update
  FE-->>U: realized profit or revert reason, explorer link
```

### D6 — Semi-automated authorization

The user configures a strategy once. The platform **finds** and **prepares** matching trades, but every trade is still signed by the user.

<!-- diagram: d6-semi-auto -->
```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant FE as Dashboard
  participant API as API
  participant EXE as Strategy matcher
  participant W as Wallet

  U->>FE: create strategy (mode SEMI_AUTO, limits)
  FE->>API: POST /strategies, then POST /strategies/id/start
  loop every published opportunity
    API-->>EXE: opportunity (via Redis)
    EXE->>EXE: match pairs, DEXs, networks, min profit, max size
    EXE->>EXE: risk checks (daily limit, kill switches)
    opt match
      EXE->>API: create pre-simulated proposal (expires in N blocks)
      API-->>FE: strategy.proposal (WS) and in-app notification
    end
  end
  U->>FE: review proposal
  alt approve before expiry
    FE->>API: POST /opportunities/id/simulate (fresh)
    API-->>FE: SIMULATED result and unsigned tx
    FE->>W: sign and send
    Note over FE,W: from here on identical to D5, from "click Execute" onward
  else ignore or expired
    API-->>FE: proposal expired
  end
```

### Step-by-step failure handling

| # | Step | Owner | Failure | Handling |
|---|---|---|---|---|
| 1 | SIWE login | api | bad signature, reused nonce, wrong chainId | 401; nonce deleted on first use |
| 2 | State read | price monitor | RPC error, lagging endpoint | failover; skip the block if no endpoint is at N |
| 3 | Detection | engine | CPU budget exceeded | cap candidates per block; metric + alert |
| 4 | Profit estimate | engine | missing native→token price | opportunity not emitted (never guess) |
| 5 | Simulate | api | state moved, revert, gas spike | return SIMULATED failure with reason; opportunity → INVALIDATED if unprofitable |
| 6 | Approval | user | rejected or insufficient balance | execution → FAILED (`USER_REJECTED`), nothing sent |
| 7 | Sign/send | user/wallet | rejected, wrong network | FE prompts to switch network; execution → FAILED |
| 8 | Inclusion | chain | dropped, replaced | tracker marks DROPPED / tracks the replacement hash |
| 9 | Execution | contract | min-out, min-profit, deadline, paused | atomic revert → REVERTED with decoded custom error; gas cost recorded as a loss |
| 10 | Record | tx tracker | worker crash | on restart reloads SUBMITTED txs (P5.17) |
| 11 | Display | web | WS disconnected | reconnect + refetch via React Query |

### D7 — Opportunity lifecycle

<!-- diagram: d7-opportunity-states -->
```mermaid
stateDiagram-v2
  [*] --> ACTIVE: engine emits (ESTIMATED)
  ACTIVE --> EXECUTING: execution started (any mode)
  ACTIVE --> EXPIRED: older than maxAgeBlocks
  ACTIVE --> INVALIDATED: re-simulation unprofitable or pool state changed
  EXECUTING --> EXECUTED: tx confirmed
  EXECUTING --> ACTIVE: tx failed or reverted and still within maxAgeBlocks
  EXECUTING --> EXPIRED: tx failed and too old
  EXPIRED --> [*]
  INVALIDATED --> [*]
  EXECUTED --> [*]
```

`OpportunityStatus = ACTIVE | EXECUTING | EXECUTED | EXPIRED | INVALIDATED`. Demo rows (`isDemo = true`) follow the same states but can only reach `EXECUTING` on chainId 31337 (ADR-015).

### D8 — Trade execution lifecycle

<!-- diagram: d8-execution-states -->
```mermaid
stateDiagram-v2
  [*] --> PENDING_SIGNATURE: manual or semi-auto
  [*] --> SUBMITTED: automated (operator signed)
  PENDING_SIGNATURE --> SUBMITTED: txHash attached
  PENDING_SIGNATURE --> FAILED: user rejected or timed out
  SUBMITTED --> CONFIRMED: receipt status 1 and confirmations reached
  SUBMITTED --> REVERTED: receipt status 0
  SUBMITTED --> DROPPED: not mined, nonce reused
  SUBMITTED --> SUBMITTED: replaced (speed-up), track new hash
  CONFIRMED --> [*]: ProfitRecord REALIZED
  REVERTED --> [*]: gas recorded as loss
  DROPPED --> [*]
  FAILED --> [*]
```

`ExecutionStatus = PENDING_SIGNATURE | SUBMITTED | CONFIRMED | REVERTED | DROPPED | FAILED`, matching BUILD_PLAN §15.

---

## 3.3 Automated mode flow

Implements [ADR-010](adr/010-automated-mode-authorization.md). **Users never hand over keys.** The platform's operator key can only call `executeArb` on executors whose owners have authorized it, and only within limits enforced in the contract.

### D9 — Onboarding: executor and operator setup

All steps here are signed by the user.

<!-- diagram: d9-automated-onboarding -->
```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant FE as Dashboard
  participant W as Wallet
  participant F as ExecutorFactory
  participant V as ArbExecutor (user owned)
  participant API as API

  U->>FE: create strategy (mode AUTOMATED)
  FE->>FE: show what is granted, limits, and how to revoke
  FE->>W: sign createExecutor()
  W->>F: createExecutor()
  F-->>V: deploy clone, owner = user
  F-->>FE: ExecutorCreated(owner, executor)
  FE->>W: sign setOperator(platformOperator, limits)
  W->>V: setOperator(operator, maxTradeSize, dailyCap, tokens, adapters, expiry)
  opt user-funded capital
    FE->>W: approve exact deposit amount
    FE->>W: sign deposit(token, amount)
    W->>V: deposit
  end
  FE->>API: POST /strategies (executorAddress, off-chain limits)
  API->>V: read owner, operator and limits on-chain
  API->>API: check that on-chain limits are within strategy config
  FE->>API: POST /strategies/id/start
  API-->>FE: strategy.status ACTIVE
```

### D10 — Unattended execution loop

<!-- diagram: d10-automated-loop -->
```mermaid
sequenceDiagram
  autonumber
  participant RD as Redis
  participant EXE as Execution service
  participant RISK as Risk service
  participant RPC as RPC
  participant K as KMS
  participant R as Private relay
  participant V as ArbExecutor (user owned)
  participant TRK as Tx tracker

  RD-->>EXE: opportunity published
  EXE->>EXE: find ACTIVE AUTOMATED strategies that match
  loop each matching strategy (idempotent jobId)
    EXE->>RISK: pre-check (kill switches, circuit breaker, daily spend, gas price cap)
    alt blocked
      RISK-->>EXE: reject with reason (audit log)
    else allowed
      EXE->>RPC: re-quote at latest block, set minOut, minProfit, deadline of 2 blocks
      EXE->>RPC: eth_call executeArb from operator
      alt simulation fails or profit below strategy minimum
        EXE->>EXE: skip, opportunity may become INVALIDATED
      else ok
        EXE->>RISK: reserve spend (atomic INCRBY with limit check)
        EXE->>RD: acquire nonce lock for operator
        EXE->>K: sign tx digest
        K-->>EXE: signature
        EXE->>R: send raw tx (private where supported)
        EXE->>RD: release nonce lock, publish execution.update SUBMITTED
        R->>V: executeArb (operator)
        V->>V: on-chain checks (operator, expiry, limits, allowlists, minOut, minProfit)
        alt success
          V-->>R: ArbExecuted, profit stays in executor (owner can withdraw)
        else failure
          V-->>R: revert, atomic
        end
        TRK->>RPC: receipt
        TRK->>RISK: settle spend, record revert for circuit breaker
        TRK->>RD: publish execution.update REALIZED or REVERTED
      end
    end
  end
```

### Where each limit is enforced

"Both" means the off-chain check saves gas by skipping obviously bad transactions, and the on-chain check is the real guarantee if the backend is compromised.

| Limit | Off-chain (risk service) | On-chain (`ArbExecutor`) |
|---|---|---|
| Operator authorized and not expired | ✅ | ✅ `operator`, `expiry` |
| Max trade size per token | ✅ | ✅ `maxTradeSize[token]` |
| Daily spend cap | ✅ (Redis counter) | ✅ `dailyCap` with `spentToday` / `dayStart` |
| Allowed tokens | ✅ | ✅ `allowedTokens` |
| Allowed DEXs (adapters) | ✅ | ✅ `allowedAdapters` |
| Min net profit | ✅ (USD, after gas) | ✅ `minProfit` in start token (passed per call; floor `minProfitFloor` set by owner) |
| Max slippage | ✅ (minOut derivation) | ✅ per-hop `minOut` |
| Deadline | ✅ (≤ 2 blocks) | ✅ `deadline` |
| Max gas price / gas spend | ✅ | — (gas is paid by the operator, not the user's capital) |
| Allowed networks | ✅ | n/a (an executor is per chain) |
| Emergency stop | ✅ kill switches | ✅ `pause()` and `revokeOperator()` |
| Withdraw funds | — | ✅ owner only, never the operator |

**Circuit breaker:** a strategy auto-pauses (and emits `strategy.status PAUSED, reason`) after 3 consecutive reverts, 5 reverts in 1 h, or realized loss including gas above `maxDailyLossUsd`. The thresholds are configurable per strategy.

### D11 — Emergency stop ladder

<!-- diagram: d11-emergency-ladder -->
```mermaid
flowchart TB
  S1["Level 1 · Stop strategy<br/>POST /strategies/id/stop<br/>off-chain, instant, user"]
  S2["Level 2 · User kill switch<br/>stops all strategies for that user<br/>off-chain, user"]
  S3["Level 3 · Pause executor<br/>ArbExecutor.pause()<br/>on-chain, user (owner)"]
  S4["Level 4 · Revoke operator<br/>revokeOperator() and withdraw()<br/>on-chain, user (owner)"]
  G1["Platform kill switch<br/>killswitch:global, all execution stops<br/>off-chain, admin"]
  G2["Guardian pause<br/>pause any executor via factory guardian<br/>on-chain, multisig, cannot withdraw"]

  S1 --> S2 --> S3 --> S4
  G1 --> G2
  S4 -. "funds always recoverable by owner" .-> SAFE(["User funds safe"])
  G2 -.-> SAFE
```

| Level | Who | Effect | Reversible |
|---|---|---|---|
| 1 Stop strategy | user | no new jobs for that strategy | yes (`start`) |
| 2 User kill switch | user | no new jobs for the user | yes |
| 3 Pause executor | user (owner) | every `executeArb` reverts, even with a valid operator | yes (`unpause`) |
| 4 Revoke operator | user (owner) | the operator loses all rights; funds can be withdrawn | re-grant needed |
| Global kill switch | admin | the execution service stops submitting | yes |
| Guardian pause | multisig | on-chain pause of executors; **no** withdrawal power | owner or guardian unpause |

---

## 3.4 Capital modes

Shown to users in the Trading Terminal and the strategy wizard (REQ-WAL-05).

| Mode | Capital | Permissions the user grants | Who signs | Risk to user funds |
|---|---|---|---|---|
| Manual · user-funded | wallet → executor, pulled in the same tx | exact-amount ERC-20 approval | user | gas on revert; capital returns in the same tx or the tx reverts |
| Manual · flash loan | Balancer / Aave, repaid in the same tx | none | user | gas on revert only |
| Semi-auto | as manual | as manual | user (per trade) | as manual |
| Automated · deposited | user's own executor balance | operator role with on-chain limits | platform operator | bounded by on-chain limits; withdrawal is owner-only |
| Automated · flash loan | flash loan | operator role with on-chain limits | platform operator | none to capital; the operator pays gas |

---

## 3.5 Latency budget

Target from block arrival to opportunity on screen. These are measured in Phase 7, and the actual numbers go in `docs/performance.md`.

| Stage | Budget (L1, 12 s blocks) | Budget (L2, ~250 ms–2 s blocks) |
|---|---|---|
| newHeads → state fetched (multicall) | 300 ms | 150 ms |
| Candidate search + exact sim | 200 ms | 100 ms |
| Persist + publish + WS push | 100 ms | 50 ms |
| **Detection total** | **≤ 600 ms** | **≤ 300 ms** |
| Automated: re-sim + sign (KMS) + submit | ≤ 500 ms | ≤ 250 ms |

On fast L2s the pipeline may skip blocks. That's fine, because every execution re-simulates at the latest block anyway.

---

## 3.6 Contract interface glossary

Names used in the diagrams above. Finalized in Phase 4 (P4.1–P4.6).

| Contract | Function / event | Caller |
|---|---|---|
| `ExecutorFactory` | `createExecutor() returns (address)`, event `ExecutorCreated(owner, executor)` | user |
| `ExecutorFactory` | `guardianPause(executor)` | guardian multisig |
| `ArbExecutor` | `executeArb(Route route, uint256 amountIn, uint256 minProfit, uint256 deadline, FundingMode mode)` | owner or operator |
| `ArbExecutor` | `setOperator(address operator, Limits limits)`, `revokeOperator()` | owner |
| `ArbExecutor` | `deposit(token, amount)`, `withdraw(token, amount, to)` | owner |
| `ArbExecutor` | `pause()`, `unpause()` | owner (+ guardian for pause) |
| `ArbExecutor` | `setAllowedToken`, `setAdapter`, `rescueERC20`, `rescueNative` | owner |
| `ArbExecutor` | events `ArbExecuted(routeHash, tokenIn, amountIn, amountOut, profit, caller)`, `OperatorSet`, `OperatorRevoked`, `Paused`, `Rescued` | — |
| `IDexAdapter` | `swap(tokenIn, tokenOut, amountIn, minAmountOut, recipient, data) returns (amountOut)` | executor only |
| `IFlashLoanProvider` | `flashLoan(token, amount, data)` → callback into executor | executor only |

`FundingMode = USER | INTERNAL | FLASH_BALANCER | FLASH_AAVE`
