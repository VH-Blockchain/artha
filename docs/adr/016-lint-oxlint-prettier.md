# ADR-016: oxlint + Prettier instead of ESLint (TypeScript 7 compatibility)

- **Status:** Accepted
- **Date:** 2026-12-04
- **Requirements:** REQ-DLV-05, Rule 1, D3 package layers
- **Amends:** BUILD_PLAN P0.4 (originally "ESLint flat config + Prettier")

## Context

The repo uses **TypeScript 7** (the native Go compiler). Checked on 2026-12-04:

- `typescript-eslint@8.74` declares `typescript: ">=4.8.4 <6.1.0"`.
- `typescript@7` no longer exports the classic compiler API (only `unstable/*` entry points).

So ESLint's TypeScript rules (especially the type-aware ones such as `no-floating-promises`) can't run against our compiler. Options were to downgrade TypeScript, install a second TypeScript 6 just for linting, or use a linter that doesn't depend on the TypeScript JS API.

## Decision

- **Linter: oxlint** (Rust, ESLint-compatible rule names), configured in `.oxlintrc.json`.
  - Plugins: `typescript`, `react`, `import`, `unicorn`, `oxc`.
  - **Type-aware rules through `oxlint-tsgolint`**, which is built on TypeScript 7 (tsgo): `no-floating-promises`, `no-misused-promises`. Unhandled promises are a real bug class in the worker, API and wallet flows.
  - **D3 layer rules** via `no-restricted-imports` overrides (e.g. `apps/web` may not import `@arb/db`, `@arb/chain`, `@arb/engine`).
- **Formatter: Prettier** for TS, JS, JSON, YAML, CSS and HTML; `forge fmt` for Solidity. Markdown is **not** auto-formatted, so hand-written tables in docs stay readable and diffs stay small.
- **Golden rule 1 (no float money)** stays in `scripts/check-golden-rules.sh`, because oxlint has no `no-restricted-syntax`. It runs in pre-commit and in CI.

## Alternatives considered

| Option | Why not chosen |
|---|---|
| ESLint + typescript-eslint with TS downgraded to 6.0 | Gives up TS 7 compile speed. A downgrade just for a linter |
| ESLint + a second TS 6 install for typescript-eslint only | Two compilers can disagree on types. Confusing errors |
| ESLint without typescript-eslint | No TS syntax support or type-aware rules, so little value |
| Biome (lint + format) | Viable, but its type-aware rules are less mature than tsgolint's TS 7 checker for promise rules |

## Consequences

- **Positive:** linting runs in milliseconds on the whole repo. Type-aware checks use the same compiler as `tsc`. Fewer dependencies.
- **Negative:** fewer third-party plugins than ESLint. Custom rules (like golden rule 1) live in scripts.
- **Revisit** when typescript-eslint supports TypeScript 7. A superseding ADR could move back if a needed rule exists only in ESLint.
- **Follow-ups:** P0.4 (config), P0.5 (lint-staged), P1.12 (CI runs `pnpm lint`).
