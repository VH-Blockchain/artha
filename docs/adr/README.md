# Architecture Decision Records

Short documents that record *why* the architecture is the way it is. Process:

1. Copy [`0000-template.md`](0000-template.md) to `NNN-short-title.md` (the next free number).
2. Open a PR with status **Proposed** (or use the "Architecture decision" issue template first).
3. On merge, set status to **Accepted**.
4. Never rewrite an accepted decision. Write a new ADR that **supersedes** it, and mark the old one `Superseded by ADR-NNN`.

| ADR | Decision | Status |
|---|---|---|
| [001](001-monorepo-pnpm-turborepo.md) | Monorepo: pnpm workspaces + Turborepo | Accepted |
| [002](002-viem-and-wagmi.md) | viem everywhere, wagmi v2 in the frontend | Accepted |
| [003](003-fastify-http-ws.md) | Fastify + Zod + WebSocket API, OpenAPI | Accepted |
| [004](004-bullmq-workers.md) | BullMQ on Redis for background workers | Accepted |
| [005](005-hardhat-and-foundry.md) | Hardhat + Foundry side by side | Accepted |
| [006](006-first-networks.md) | Mainnet fork for dev/test; one L2 live first; Sepolia staging | Accepted |
| [007](007-first-dexes.md) | Uniswap V2 + SushiSwap first, then Uniswap V3 | Accepted |
| [008](008-adapter-call-model.md) | Stateless adapters via `call`; no delegatecall / generic call | Accepted |
| [009](009-auth-siwe-jwt.md) | SIWE + short-lived JWT; hashed API keys | Accepted |
| [010](010-automated-mode-authorization.md) | Automated mode: per-user executor + on-chain operator limits | Accepted |
| [011](011-money-types.md) | Money as bigint / uint256 / NUMERIC | Accepted |
| [012](012-candidate-search-vs-exact-evaluation.md) | Float candidate search → exact bigint sim → eth_call | Accepted |
| [013](013-private-transaction-submission.md) | Private submission where supported (reduces MEV, doesn't eliminate it) | Accepted |
| [014](014-observability.md) | pino + OpenTelemetry + Prometheus/Grafana | Accepted |
| [015](015-demo-mode-isolation.md) | Demo mode isolated from production and always labeled | Accepted |
| [016](016-lint-oxlint-prettier.md) | oxlint (type-aware via TS 7) + Prettier instead of ESLint | Accepted |
