# ADR-001: Monorepo with pnpm workspaces + Turborepo

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-DLV-05, REQ-BE-06

## Context

Frontend, API, workers, the arbitrage engine and the contracts SDK all share types: DTOs, enums, ABIs, network config and bigint helpers. Copying them between repos causes drift. For example, a `ResultKind` mismatch between API and UI would break Rule 3.

## Decision

Use a single repository with **pnpm workspaces** (`apps/*`, `packages/*`, `contracts`) and **Turborepo** for task orchestration and caching. Packages are named `@arb/<name>`. Shared code lives in `packages/` and is consumed as TypeScript workspace dependencies.

## Alternatives considered

| Option | Why not chosen |
|---|---|
| Polyrepo | Type drift; cross-repo PRs for one feature |
| Nx | More powerful but heavier; we don't need generators or plugins |
| npm/yarn workspaces | pnpm is faster, stricter (no phantom deps) and already installed (9.15) |

## Consequences

- **Positive:** One PR can change the contract ABI, the engine and the UI together. Cached CI builds.
- **Negative:** Docker builds must use `turbo prune` to avoid copying the whole repo.
- **Follow-ups:** P0.2, P8.1.
