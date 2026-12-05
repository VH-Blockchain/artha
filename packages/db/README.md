# @arb/db

Postgres (Prisma 7 + `pg` driver adapter) and Redis access. Schema reference: BUILD_PLAN §15.

| Path | What |
|---|---|
| `prisma/schema.prisma` | 19 models. Raw amounts `Decimal(78,0)`, USD `Decimal(38,18)`, addresses lowercase |
| `prisma/migrations/` | SQL migrations, committed. Includes hand-written invariants (below) |
| `prisma.config.ts` | Reads `DATABASE_URL` from the root `.env` |
| `src/client.ts` | `createDb(url, { schema? })` |
| `src/money.ts` | bigint ↔ NUMERIC, exactly. `Prisma.Decimal` never leaves this package |
| `src/repositories/` | registry sync, opportunities, users/wallets, audit log |
| `src/seed-demo.ts` | 🧪 demo opportunities (ADR-015) |
| `src/generated/` | Prisma client, **git-ignored**, regenerated on `pnpm install` |

## Commands (from the repo root)

```bash
pnpm db:migrate              # apply pending migrations (prisma migrate deploy)
pnpm db:status               # what's applied
pnpm db:seed                 # networks, DEXes, allowlisted tokens from packages/config/networks
pnpm db:seed:demo            # + 3 demo opportunities on Ethereum (needs DEMO_MODE=true; refused in production)
pnpm db:migrate:new <name>   # after editing schema.prisma: write + apply a new migration
pnpm db:generate             # regenerate the client (install does this)
```

## Changing the schema

`prisma migrate dev` needs a *shadow database*, and the local `arb` role can't `CREATE DATABASE`. So new migrations are generated with **`pnpm db:migrate:new <name>`**: it applies pending migrations, diffs the database against `schema.prisma` (`prisma migrate diff`), writes `prisma/migrations/<timestamp>_<name>/migration.sql`, applies it and regenerates the client. Review the SQL, then commit it together with `schema.prisma`.

- **Never edit a migration that has been applied** (anywhere). Add a new one. Prisma checksums applied files.
- CI migrates an empty database and fails if `schema.prisma` and the migrations disagree (drift).

## Invariants enforced by the database

Written by hand in the migrations, because Prisma's schema can't express them. `migrate diff` doesn't see them, so it never drops them.

| Constraint | Rule |
|---|---|
| `profit_records_realized_only` | profit records are REALIZED only (golden rule 3) |
| `arbitrage_opportunities_demo_consistent` | `isDemo` ⇔ `resultKind = DEMO` (ADR-015) |
| `arbitrage_opportunities_not_realized` | opportunities are never REALIZED |
| `arbitrage_opportunities_amounts_nonneg` | raw amounts ≥ 0 (`netProfit` may be negative) |
| `*_address_lowercase` | wallets, tokens, pools store lowercase addresses |
| `strategy_configurations_one_current` | at most one current config per strategy |
| `pools_demo_never_validated` | a demo pool can never be marked validated |

## Tests

`pnpm --filter @arb/db test` runs unit tests always, and the integration suite when `DATABASE_URL` is set in the environment (CI sets it):

```bash
DATABASE_URL=postgresql://arb:arb@127.0.0.1:5432/arb pnpm --filter @arb/db test
```

Each run migrates a throwaway schema (`test_<pid>_<time>`) from zero, runs against it and drops it.
