# ADR-003: Fastify + Zod + @fastify/websocket for the API

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-API-01..05

## Context

We need REST and WebSockets, strict input validation, rate limiting, request tracing and OpenAPI docs. Validation schemas should be shared with the frontend.

## Decision

Use **Fastify** with `fastify-type-provider-zod`. The Zod schemas live in `@arb/shared` and are reused by the FE. Plugins: `@fastify/swagger` + `swagger-ui` (OpenAPI at `/docs`), `@fastify/websocket`, `@fastify/rate-limit` (Redis store), `@fastify/helmet` and `@fastify/cors`. Logging is pino (built in), with request IDs.

## Alternatives considered

| Option | Why not chosen |
|---|---|
| Express | Slower; validation, OpenAPI and typing all need extra glue |
| NestJS | Heavy DI framework; adds ceremony for an MVP |
| tRPC | Great for TS clients, but external API consumers need REST + OpenAPI |

## Consequences

- **Positive:** One schema drives validation, types and docs.
- **Negative:** WS fan-out across replicas needs Redis pub/sub (planned in P5.13).
- **Follow-ups:** P1.8, P5.12, P5.13.
