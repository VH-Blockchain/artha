# Environment Variables

> Expands [BUILD_PLAN.md §5.3](../../BUILD_PLAN.md#53-environment-variables-envexample). Three files must agree, and `packages/config/src/config.test.ts` fails CI if they don't:
>
> | File | Role |
> |---|---|
> | `packages/config/src/env.ts` | **Source of truth.** Zod schema, validated at boot (fail fast) |
> | `.env.example` | Template you copy to `.env` (contains no secrets) |
> | this document | Meaning, defaults and per-environment rules |
>
> Credentials (how to get them): [credentials.md](credentials.md). Check your `.env`: `pnpm preflight`.

## 1. How configuration is loaded

1. One `.env` at the **repo root** serves every app. The API and worker load it through `loadEnv()`. Vite reads it with `envDir` set to the repo root.
2. Real environment variables **win** over `.env`, which never overrides them (that's how CI and deployments inject values).
3. Values are validated once at startup. Any error stops the process with a list of every problem.
4. `.env` is git-ignored and should be `chmod 600`. Preflight checks both.
5. Unknown keys in `.env` (usually typos like `DATABSE_URL`) are flagged by `pnpm preflight`.

## 2. Reference

**Needed** = first BUILD_PLAN phase that reads it. **Secret** = never log, never commit, never put in `VITE_*`.

### Runtime

| Variable | Default | Needed | Secret | Description |
|---|---|---|---|---|
| `NODE_ENV` | `development` | 1 | | `development` \| `test` \| `production`. Library behavior (pretty logs, etc.) |
| `APP_ENV` | `development` | 1 | | `development` \| `test` \| `staging` \| `production`. **Our** environment tier; drives the rules in §3 |
| `DEMO_MODE` | `false` | 1 | | Seeds and labels simulated opportunities. Refused in production (ADR-015) |
| `LOG_LEVEL` | `info` | 1 | | `fatal` … `trace` (pino) |

### API

| Variable | Default | Needed | Secret | Description |
|---|---|---|---|---|
| `API_HOST` | `127.0.0.1` | 1 | | Bind address. Use `0.0.0.0` only behind a proxy or in a container |
| `API_PORT` | `4000` | 1 | | API port. The Vite dev proxy follows it |
| `CORS_ORIGINS` | `http://127.0.0.1:5173,http://localhost:5173` | 1 | | Comma-separated allowed origins. Production: https only, no localhost |

### Data stores and local chain

| Variable | Default | Needed | Secret | Description |
|---|---|---|---|---|
| `DATABASE_URL` | none | 1 | **yes** (password) | `postgresql://user:pass@host:5432/db`. Required in staging and production |
| `REDIS_URL` | `redis://127.0.0.1:6379` | 1 | if it has a password | `redis://` or `rediss://` (TLS) |
| `LOCAL_RPC_URL` | none | 1 | | Local anvil node (`pnpm anvil`). Shown in health as chainId 31337 |

### Chains and credentials

| Variable | Default | Needed | Secret | Description |
|---|---|---|---|---|
| `RPC_URLS_<chainId>` | none | 2 | **yes** (key in URL) | Comma-separated, priority order = failover order. `<chainId>` must exist in `packages/config/networks/` |
| `EXECUTOR_FACTORY_<chainId>` | registry `deployments` | 6 | | Our ExecutorFactory address for a chain without a registry deployment (local forks: from `contracts/deployments/localhost-<id>.json`) |
| `ADAPTER_<DEX>_<chainId>`, `FLASH_MODULE_<PROVIDER>_<chainId>`, `ARBEXECUTOR_IMPLEMENTATION_<chainId>`, `DEPLOY_ADMIN_<chainId>`, `DEPLOY_GUARDIAN_<chainId>`, `DEPLOYER_<chainId>` | none | 7 | | Deployment record appended by `deploy:mainnet` (informational; the registry `deployments` is the source of truth). See `docs/runbooks/mainnet-deploy.md` |
| `PRIVATE_RELAY_URL_<chainId>` | none | 5 | maybe | One URL. Private submission (ADR-013) |
| `FORK_RPC_URL` | none | 2 | **yes** | Archive-capable mainnet RPC for `anvil --fork-url` |
| `FORK_BLOCK_NUMBER` | none | 2 | | Pinned block for deterministic fork tests |
| `COINGECKO_API_KEY` | none | 3 (optional) | **yes** | USD display fallback only |
| `ETHERSCAN_API_KEY` | none | 8 | **yes** | Contract verification |
| `DEPLOYER_ADDRESS` | none | 8 | | **Public** testnet deployer address. Its key stays in `cast wallet` keystore |
| `ALLOW_PUBLIC_MEMPOOL` | `false` | 7 | | Staging/production refuse automated trades on public-mempool chains (Ethereum, BSC, Polygon) unless `PRIVATE_RELAY_URL_<chainId>` is set. `true` accepts the front-running risk explicitly |
| `JWT_SECRET_PREVIOUS` | none | 7 | ✅ | The previous signing key during a rotation: verify-only, so tokens issued before the switch keep working until they expire. Remove after one access TTL (runbook: `docs/runbooks/secret-rotation.md`) |
| `JWT_SECRET` | none (dev/test: random per process) | 5 | ✅ | HS256 key for access JWTs, ≥ 32 chars (`openssl rand -base64 48`). Required in staging/production. Never `VITE_*` |
| `JWT_ACCESS_TTL_SECONDS` | `900` | 5 | | Access token lifetime (ADR-009: 15 min) |
| `REFRESH_TTL_SECONDS` | `604800` | 5 | | Refresh cookie lifetime (rotated on every use) |
| `SIWE_DOMAIN` | `127.0.0.1:5173` | 5 | | EIP-4361 domain the dashboard is served from; SIWE messages for other domains are refused. In `development`/`test`, `localhost`, `127.0.0.1` and `[::1]` match each other (same port) |
| `SIWE_URI` | `http://127.0.0.1:5173` | 5 | | Expected EIP-4361 URI origin |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | none | 5 | | OTLP/HTTP collector for request traces (e.g. `http://localhost:4318`); tracing off when empty |
| `OPERATOR_KEY_SOURCE` | `kms` | 5 | | `kms` \| `env-dev-only`. `env-dev-only` is refused outside development/test (ADR-010) |
| `OPERATOR_PRIVATE_KEY` | none | 5 | ✅ | Dev/test only, with `OPERATOR_KEY_SOURCE=env-dev-only` (e.g. an anvil key). Boot fails anywhere else (ADR-010). Signs automated trades as the platform operator |
| `OPERATOR_ADDRESS` | none (dev: derived from `OPERATOR_PRIVATE_KEY`) | 6 | | Public address of the platform operator, shown in the strategy wizard for `setOperator` |
| `OPERATOR_KMS_KEY_ID` | none | 8 | | KMS key identifier (not the key). Required in production when `OPERATOR_KEY_SOURCE=kms` |

### Frontend (public bundle)

Anything prefixed `VITE_` is compiled into JavaScript that every visitor downloads. **No secrets here, ever** (preflight checks this).

| Variable | Default | Needed | Secret | Description |
|---|---|---|---|---|
| `VITE_API_URL` | empty (same origin) | 1 | no | API base URL. Empty in dev means requests go through the Vite proxy to `API_PORT` |
| `VITE_LOCALDEX_RPC_URL` | `http://127.0.0.1:8546` | 7 | no | RPC of the local DEX fixture chain 31338 (`pnpm --filter @arb/e2e chain`), used by the dashboard's wallet transport |
| `VITE_WALLETCONNECT_PROJECT_ID` | none | 6 | no (public by design) | 32-hex Reown project ID. Protect it with the dashboard's domain allowlist |

## 3. Environment profiles

| Rule | development | test | staging | production |
|---|---|---|---|---|
| `DEMO_MODE=true` allowed | ✅ | ✅ | ✅ (labeled) | ❌ boot fails |
| `OPERATOR_KEY_SOURCE=env-dev-only` | ✅ anvil key only | ✅ | ❌ boot fails | ❌ boot fails |
| `DATABASE_URL` required | – | – | ✅ | ✅ |
| `NODE_ENV` must be `production` | – | – | – | ✅ |
| `CORS_ORIGINS` https and not localhost | – | – | recommended | ✅ enforced |
| `OPERATOR_KMS_KEY_ID` required (with `kms`) | – | – | – | ✅ |
| Where values come from | `.env` | test code / CI env | secret manager → env | secret manager → env |
| Separate keys and databases | own | own (throwaway) | own | own |

Tests never read your `.env` implicitly: they pass explicit values (`loadEnv({...}, { dotenv: false })`) or read `REDIS_URL` / `LOCAL_RPC_URL` from the process environment to opt into integration tests.

## 4. Planned variables (not read yet)

These come with the phase that first uses them. They go into the schema, `.env.example` and this table at that point, not before (an unused variable is a silent typo trap).

| Variable | Phase / task | Secret | Purpose |
|---|---|---|---|
| `JWT_SECRET` | P5.1 | **yes** | Signs access tokens (rotate; ≥ 32 random bytes) |
| `JWT_ACCESS_TTL_SEC`, `JWT_REFRESH_TTL_SEC` | P5.1 | | Token lifetimes (ADR-009: 15 min access) |
| `SIWE_DOMAIN`, `SIWE_URI` | P5.1 | | Expected domain and URI in SIWE messages |
| `OPERATOR_PRIVATE_KEY` | P5.15 | **yes** | **Dev only**, with `OPERATOR_KEY_SOURCE=env-dev-only`, and only an anvil test key |
| (no `VITE_WS_URL`) | P6.5 | no | The dashboard derives the WebSocket URL from `VITE_API_URL` (`http→ws` + `/ws`), or same-origin `/ws` through the Vite proxy when empty |
| `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW` | P5.12 / P7.8 | | Global API limit per user (or per IP when signed out): default 300 per `1 minute`. Sensitive routes keep their own stricter limits |
| `CONFIRMATIONS_<chainId>` | P5.16 | | Confirmations before REALIZED |

## 5. Adding a variable (checklist)

1. Add it to `envSchema` in `packages/config/src/env.ts`, with a format check and a default if safe.
2. Add it to `.env.example` with a one-line comment (no real values).
3. Add a row to §2 here (and §3 if a tier rule applies).
4. If it's a credential, add a check in `tools/src/checks.ts` and a section in `credentials.md`.
5. `pnpm verify`. The sync test tells you what you missed.
