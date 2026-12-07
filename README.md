<p align="center"><img src="docs/brand/artha-logo.svg" alt="Artha, Intelligent Arbitrage" width="520"></p>

# Artha: Intelligent Arbitrage

Non-custodial EVM multi-DEX arbitrage: real-time opportunity detection, exact simulation and atomic on-chain execution.

- **Plan:** [BUILD_PLAN.md](BUILD_PLAN.md) · **Architecture:** [docs/architecture.md](docs/architecture.md) · **Decisions:** [docs/adr/](docs/adr/README.md)
- **Requirements:** [docs/requirements.md](docs/requirements.md) · **Rules:** [docs/engineering-rules.md](docs/engineering-rules.md) · **Workflow:** [CONTRIBUTING.md](CONTRIBUTING.md)

> Status: Phase 0/1 foundation. No arbitrage logic yet. See the BUILD_PLAN checkboxes.

## Local setup (no Docker)

### 1. Prerequisites

| Tool | Version | Check |
|---|---|---|
| Node.js | **24 LTS** (`.nvmrc`) | `nvm install && nvm use` |
| pnpm | 9.15 | `pnpm -v` |
| PostgreSQL | 14+ | `pg_isready` |
| Redis | 6+ | `redis-cli ping` |
| Foundry | 1.5+ | `forge --version` (install: `curl -L https://foundry.paradigm.xyz \| bash && foundryup`) |

### 2. Database user (one-time)

```bash
sudo -u postgres psql -c "CREATE ROLE arb LOGIN PASSWORD 'arb';" -c "CREATE DATABASE arb OWNER arb;"
```

These are local development credentials only. They match `DATABASE_URL` in `.env.example`.

### 3. Install and configure

```bash
nvm use
pnpm install
cp .env.example .env && chmod 600 .env   # every variable: docs/setup/environment.md
pnpm db:migrate                          # create the tables
pnpm db:seed:demo                        # registry + 🧪 demo opportunities (or db:seed for registry only)
```

Schema changes and database commands: [packages/db/README.md](packages/db/README.md).

### 4. Run

```bash
pnpm anvil                  # terminal 1: local chain on :8545 (optional; enables the RPC check)
pnpm dev                    # terminal 2: api :4000, worker, web :5173
```

| URL | What |
|---|---|
| http://127.0.0.1:5173 | Dashboard (Overview shows live system status) |
| http://127.0.0.1:4000/api/v1/health | Health JSON: Postgres, Redis, worker heartbeat, RPC (200 = ok, 503 = degraded) |
| http://127.0.0.1:4000/docs | OpenAPI / Swagger UI |

Run a single app with `pnpm dev:api`, `pnpm dev:worker` or `pnpm dev:web`.

### 5. Verify

```bash
pnpm preflight              # tools, services, credentials for the current phase (--phase N to preview)
pnpm verify                 # golden rules + lint + format check + typecheck + all tests
pnpm lint:fix && pnpm format # autofix lint, then format (Prettier + forge fmt)
pnpm contracts:build        # hardhat build   (or: cd contracts && forge build)
pnpm registry:verify        # prove network-registry addresses on-chain (needs RPC_URLS_<id> or --rpc)
```

Tests that need real services run automatically when available: Redis (`REDIS_URL`) and `anvil`. Otherwise they are skipped.

Commits go through git hooks (lint-staged, golden rules, commitlint). See [CONTRIBUTING.md §2](CONTRIBUTING.md#2-task-ids-and-commits).

## Repository layout

See [BUILD_PLAN.md §4](BUILD_PLAN.md#4-repository-structure). In short: `apps/` (web, api, worker), `packages/` (shared libraries), `contracts/` (Hardhat 3 + Foundry), `docs/`, `scripts/`.
Docker, Compose and monitoring (`infra/`) are deferred to Phase 8.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Need an RPC key, WalletConnect ID, …? | [docs/setup/credentials.md](docs/setup/credentials.md), then `pnpm preflight --phase N` |
| Health: `password authentication failed for user "arb"` | Run step 2, or point `DATABASE_URL` at an existing role |
| Health: worker `no heartbeat` | Start the worker (`pnpm dev:worker`); check Redis |
| Wallet sign-in fails with `SIWE_WRONG_DOMAIN` | Open the dashboard at the host in `SIWE_DOMAIN`. In development `localhost`, `127.0.0.1` and `[::1]` are interchangeable (same port); staging and production need an exact match |
| `EADDRINUSE :4000` / `:5173` | Change `API_PORT` in `.env` (the Vite proxy follows it), or stop the other process |
| Web tests fail with `reading 'bind'` | You're on Node 20. Run `nvm use` (Node 24) |
# arbitrage
# artha
