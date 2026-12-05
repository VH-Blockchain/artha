# @arb/api

Fastify REST + WebSocket API (ADR-003). Base path `/api/v1`; OpenAPI and Swagger UI are served at **`/docs`** (JSON at `/docs/json`). Request and response schemas are the shared Zod schemas in `@arb/shared` (`packages/shared/src/api.ts`), which the frontend reuses.

```bash
pnpm --filter @arb/api dev     # http://127.0.0.1:4000/docs
pnpm --filter @arb/api test    # unit tests always; integration tests when DATABASE_URL + REDIS_URL are set
```

## Auth (P5.1–P5.3, ADR-009)

| Mechanism | How | Notes |
|---|---|---|
| SIWE login | `GET /auth/nonce` → the wallet signs EIP-4361 → `POST /auth/verify` | The API checks domain (`SIWE_DOMAIN`), URI origin (`SIWE_URI`), chainId (a registry network), expiry / notBefore / issuedAt (≤ 10 min old) and the signature (EOA, or ERC-1271/6492 via a chain client). The nonce is **single-use** (an atomic Redis `DEL`), so a replayed message is refused. |
| Access token | `Authorization: Bearer <jwt>` | HS256, `JWT_ACCESS_TTL_SECONDS` (15 min). `JWT_SECRET` is required in staging and production; dev/test without one get a random per-process key. |
| Refresh | `POST /auth/refresh` with the `arb_rt` cookie | httpOnly, Secure, SameSite=Strict, path `/api/v1/auth`. The token is opaque, SHA-256 in Redis, and **rotated on every use**. Replaying an old token revokes the whole family (`REFRESH_REUSED`). `POST /auth/logout` revokes. |
| API keys | `X-API-Key: arb_…` | Created with `POST /api-keys` (shown once), stored as SHA-256 only. Scopes: `read`, `simulate`, `strategy:write`. Keys can never manage keys, kill switches or admin routes (session only). |
| Roles | `USER`, `ADMIN` | `/admin/*` requires an ADMIN session. Every state-changing request is audit-logged. |

## Endpoints (BUILD_PLAN §16)

| Area | Routes |
|---|---|
| System | `GET /health`, `GET /networks` |
| Reference (P5.4) | `GET /dexs`, `/tokens`, `/pools`: filters `chainId`, `dex`, `token`; cursor pagination (`cursor`, `limit` ≤ 200, `nextCursor`) |
| Opportunities (P5.5–P5.6) | `GET /opportunities` (filters `chainId`, `minProfitUsd`, `type`, `status`, `token`, `dex`, `sort=profit|recent|risk`), `GET /opportunities/:id`, `POST /opportunities/:id/simulate` |
| Execution (P5.7) | `POST /arbitrage/execute`: MANUAL/SEMI_AUTO return an unsigned tx (the backend never signs for users) and a `PENDING_SIGNATURE` trade; AUTOMATED runs static limit checks and queues job `opportunityId:strategyId` on the `execution` queue (worker: P5.15) |
| Trades (P5.8) | `GET /trades`, `GET /trades/:id`, `PATCH /trades/:id { txHash }`: the tx must exist on-chain, come from the caller's wallet and target an executor the caller owns |
| Strategies (P5.9) | `GET/POST /strategies`, `GET/PATCH /strategies/:id` (a config change = new version), `POST /strategies/:id/start`, `POST /strategies/:id/stop` (always allowed) |
| Analytics (P5.10) | `GET /analytics?period=day|week|month&strategyId=&from=&to=`: REALIZED profit only; buckets, totals, success rate, gas, by DEX, by strategy |
| Notifications (P5.11) | `GET /notifications?unread=`, `POST /notifications/read { ids? }` (also pushed live on `notifications:{userId}`) |
| Account | `POST/GET /api-keys`, `DELETE /api-keys/:id`, `GET/POST /me/kill-switch` (D11 level 2: stops every strategy, blocks automated jobs) |
| Admin (P5.3) | `GET/POST /admin/kill-switch` (global, D11), `PATCH /admin/tokens/:id`, `PATCH /admin/dexes/:id`, `GET /admin/users`, `PATCH /admin/users/:id/role` |

### Simulation (`POST /opportunities/:id/simulate`)

1. Re-reads every pool of the route at a pinned latest block and re-simulates the route exactly (`@arb/engine`).
2. Prices gas (fee history, plus the L1 data fee on L2s) and USD from on-chain pool states only.
3. Returns `fundingOptions[]` with honest availability and reason codes (docs/ux/capital-modes.md §7): `NO_EXECUTOR`, `INSUFFICIENT_BALANCE`, `INSUFFICIENT_EXECUTOR_BALANCE`, `PROVIDER_NOT_ON_NETWORK` and `UNPROFITABLE_WITH_FEES`.
4. With `executorAddress` (verified on-chain to be owned by the caller), it `eth_call`s the real `executeArb` from the caller's wallet and returns `resultKind: "SIMULATED"` plus a ready-to-sign `txRequest` (`to`, `data`, `value`, `gas` = 1.2 × estimate, EIP-1559 fees). Without one, the result is `ESTIMATED` and `txRequest` is `null`.

Demo opportunities (ADR-015) are only listed when `DEMO_MODE=true`, are flagged `isDemo`, and are refused by simulate/execute (`DEMO_NOT_EXECUTABLE`).

## Cross-cutting (P5.12)

- **Errors:** always `{ error: { code, message, requestId, details? } }`; validation failures are `400 VALIDATION_ERROR` with `details[]`.
- **Rate limits:** `@fastify/rate-limit` with a Redis store, shared across replicas, keyed by user when authenticated and by IP otherwise. Defaults: 300/min globally; `auth/nonce` 30, `auth/verify` 20, `simulate` 30 and `execute` 20 per minute. Over the limit returns `429 RATE_LIMITED`.
- **Audit:** every successful POST/PUT/PATCH/DELETE is recorded in `audit_logs` (route pattern, actor, entity id, IP, request id; never bodies).
- **Tracing:** an OpenTelemetry server span per request, joined to incoming `traceparent`, exported over OTLP/HTTP when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. DB/RPC child spans come with Phase 7.
- **Security headers** via `@fastify/helmet`; CORS limited to `CORS_ORIGINS` with credentials; logs redact `authorization`, `cookie`, `x-api-key` and `access_token`.

## WebSocket `/ws` (P5.13)

Connect with `?access_token=<jwt>` (browsers) or an `Authorization` header. Without a token the socket is anonymous; an invalid token closes it with code `4401`.

| Client → server | Server → client |
|---|---|
| `{ "op": "subscribe", "channel": "opportunities:1" }` (or `channels: [...]`) | `{ channel, event, data, ts }`. Control events (`welcome`, `subscribed`, `unsubscribed`, `error`, `pong`) arrive on channel `control` |
| `{ "op": "unsubscribe", "channel": … }`, `{ "op": "ping" }` | |

| Channel | Who | Events |
|---|---|---|
| `opportunities:{chainId}` | anyone | `opportunity.new`, `.update` (summary), `.expired` (`{ id }`), from the engine's `opps:{chainId}` |
| `system` | anyone | `kill_switch`, `rpc_degraded` |
| `executions:{userId}` | that user (JWT) | `execution.update` |
| `strategies:{userId}` | that user | `strategy.status`, later `strategy.proposal` |
| `notifications:{userId}` | that user | `notification.new` |

Fan-out across replicas uses Redis: publishers (API or workers) `PUBLISH ws:{channel} {event,data,ts}`, and every replica forwards to its local subscribers. The server pings every 30 s and drops sockets that missed a pong. Slow consumers get a per-socket queue of 500 messages that drops the oldest. Clients resubscribe after reconnecting.

## Tests

- `src/app.test.ts`, `src/auth/auth.test.ts`, `src/services/services.test.ts`: always run. They cover health, OpenAPI coverage of every §16 route, error shapes, validation, JWT, refresh rotation and reuse, SIWE (every rejection reason, single-use nonce, ERC-1271 fallback), strategy pre-checks and the kill-switch fail-safe.
- `src/api.integration.test.ts`: real Postgres (a throwaway schema migrated from zero) and Redis (DB 15). It covers the full SIWE flow, API keys and scopes, RBAC and audit, pagination, demo isolation, simulate against a fake chain (funding options, SIMULATED tx request, foreign executor refused), manual execute plus on-chain-verified hash attach, strategy versions and start/stop, automated queueing and limit refusals, both kill switches, analytics, notifications, 429, and WebSockets (auth, channel ACLs, Redis fan-out, the engine bridge, 4401).

Not in this section (5D): the risk service, the execution and tx-tracker workers, and realized PnL from receipts (P5.14–P5.17).
