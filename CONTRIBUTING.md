# Contributing & Workflow

How we work on this repo. This puts [BUILD_PLAN.md §0](BUILD_PLAN.md#0-how-to-use-this-plan) into practice.

## 1. Phases and the `main` branch

- Work in phase order (0 → 8). **A phase starts only after the previous phase's Definition of Done (DoD) is fully ticked.**
- **All work happens directly on `main`.** No phase or task branches.
- Commit in small steps (about one checkbox per commit), and run `pnpm verify` before every push so `main` stays green.
- A phase is closed when every DoD item is ticked in `BUILD_PLAN.md`.

## 2. Task IDs and commits

Every checkbox in the plan has an ID (`P<phase>.<n>`, e.g. `P3.4`). Use it in commit messages and issue titles.

Commit format ([Conventional Commits](https://www.conventionalcommits.org/)):

```
<type>(<scope>): <task-id> <summary>

feat(engine): P3.4 bounded DFS triangular cycle search
fix(contracts): P4.4 reset approval to zero after hop
docs(adr): P0.6 record ADR-010 automated-mode authorization
```

- **types:** `feat` `fix` `refactor` `test` `docs` `chore` `ci` `perf` `build` `security` `style` `revert`
- **scopes** (optional): `web` `api` `worker` `shared` `config` `chain` `dex` `amm-math` `engine` `execution` `e2e` `db` `contracts` `infra` `docs` `adr` `ci` `tools` `deps`
- The `commit-msg` hook (commitlint, `commitlint.config.mjs`) **rejects** an unknown type or scope and a header over 100 characters. It only **warns** when the task ID is missing (fine for typo fixes).
- About one checkbox per commit (or per small PR).
- Requirement IDs from [docs/requirements.md](docs/requirements.md) (e.g. `REQ-PRF-03`) can go in the commit body.

### Git hooks (installed by `pnpm install`)

| Hook | Runs | Blocks the commit when |
|---|---|---|
| `pre-commit` | `lint-staged`: `oxlint --type-aware --deny-warnings --fix` + `prettier --write` on staged TS/JS; Prettier on JSON/YAML/CSS/HTML; `forge fmt` on `.sol`. Then `./scripts/check-golden-rules.sh` | any lint error **or warning**, or a golden-rule violation |
| `commit-msg` | `commitlint` | the message isn't a valid Conventional Commit (see above) |

Hooks pick the Node version from `.nvmrc` themselves (git runs them with your shell's default Node). Bypassing them with `--no-verify` is for emergencies only: CI runs the same checks.

### Lint and format

```bash
pnpm lint            # oxlint, type-aware (ADR-016). Layer rules live in .oxlintrc.json overrides
pnpm lint:fix        # apply the safe autofixes
pnpm format          # Prettier + forge fmt (contracts)
pnpm format:check    # what CI runs
pnpm verify          # golden rules + lint + format check + typecheck + tests: run before pushing
```

Silencing a lint rule needs a reason: `// oxlint-disable-next-line <rule> -- <why>`, or a comment on the line above.

## 3. Scope labels

| Label | Meaning |
|---|---|
| **MVP** | Required for the first working release. |
| **Later** | Post-MVP. Skip on the first pass and track as a GitHub issue. |
| 🔑 | Needs API credentials or an RPC key. |
| 📜 | Needs deployed contracts. |
| 🌐 | Needs external provider access. |
| 🧪 | Demo/simulated data. Must be visibly labeled in the UI and flagged `isDemo` in the DB. |

Use these same names for GitHub issue labels: `mvp`, `later`, `needs-credentials`, `needs-contracts`, `needs-external`, `demo-data`, plus `phase-0` … `phase-8`.

## 4. Golden rules

The six rules in [docs/engineering-rules.md](docs/engineering-rules.md) apply to every change. Changes that break them are not pushed. The automated part runs with:

```bash
./scripts/check-golden-rules.sh
```

## 5. Architecture decisions

Changing anything in [docs/adr/](docs/adr/README.md) needs a new ADR that supersedes the old one. Never edit an accepted ADR's decision in place; you may fix typos and update its status.

## 6. Definition of Done for every change

- [ ] The task ID(s) are in the commit message and the boxes are ticked in `BUILD_PLAN.md`
- [ ] Tests were added or updated
- [ ] `pnpm verify` passes (golden rules, lint with zero warnings, formatting, types, tests)
- [ ] New env vars are in `.env.example`, with no secrets committed
- [ ] Docs and the OpenAPI spec are updated if behavior changed
- [ ] Security impact was considered (see the BUILD_PLAN §18 checklist)
