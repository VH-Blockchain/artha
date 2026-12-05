#!/usr/bin/env bash
# Automated part of docs/engineering-rules.md.
#   Rule 1 — no floating point on money paths
#   Rule 4 — no secrets / committed env files
#   Rule 6 — no user key-material fields in API/DB code
#
# Escape hatches (must include a reason, reviewed in PR):
#   // float-ok: <reason>     — e.g. log-rate weights used only to rank candidates (ADR-012)
#   // secret-ok: <reason>    — e.g. well-known public test vector
#
# Usage: ./scripts/check-golden-rules.sh        (exit 1 on any violation)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

SELF="scripts/check-golden-rules.sh"
fail=0

# Tracked + untracked-but-not-ignored files (works before the first commit too).
list_files() {
  # Existing files only: a tracked file deleted in the working tree is not scanned.
  git ls-files -co --exclude-standard -- "$@" 2>/dev/null | grep -v -x "$SELF" | while IFS= read -r f; do [[ -f "$f" ]] && echo "$f"; done || true
}

report() { # $1 rule, $2 message, $3 matches
  echo "✗ $1 — $2"
  echo "$3" | sed 's/^/    /'
  echo
  fail=1
}

# ---------------------------------------------------------------- Rule 1
# Packages where amounts / profit are computed. Frontend charts are excluded
# (display edge); add paths here as packages are created.
MONEY_PATHS=(
  packages/shared packages/amm-math packages/engine packages/dex-adapters
  packages/chain packages/db apps/api/src apps/worker/src
)
FLOAT_PATTERN='\bparseFloat\(|\bNumber\(|\.toFixed\(|\bMath\.(round|floor|ceil|pow)\(|\bparseInt\('

mapfile -t money_files < <(list_files "${MONEY_PATHS[@]}" | grep -E '\.(ts|tsx|js|mjs)$' || true)
if ((${#money_files[@]})); then
  hits=$(grep -HnE "$FLOAT_PATTERN" "${money_files[@]}" | grep -v 'float-ok:' || true)
  [[ -n "$hits" ]] && report "Rule 1" "floating-point / lossy numeric conversion in a money path (use bigint, parseUnits/formatUnits, mulDiv)" "$hits"
fi

# 1b. Profit path (Phase 3 DoD): no float or lossy conversion at all, and no `float-ok` escape.
mapfile -t profit_files < <(list_files packages/engine/src/profit | grep -E '\.(ts|tsx)$' || true)
if ((${#profit_files[@]})); then
  hits=$(grep -HnE "$FLOAT_PATTERN|\bMath\.|\bparseFloat\b|\bNumber\b" "${profit_files[@]}" || true)
  [[ -n "$hits" ]] && report "Rule 1" "float in packages/engine/src/profit (no escape hatch there: bigint only)" "$hits"
fi

# ---------------------------------------------------------------- Rule 4
# 4a. Committed env files (only .env.example is allowed).
env_hits=$(list_files | grep -E '(^|/)\.env($|\.)' | grep -vE '(^|/)\.env\.example$' || true)
[[ -n "$env_hits" ]] && report "Rule 4" "env file tracked by git (only .env.example is allowed)" "$env_hits"

mapfile -t src_files < <(list_files | grep -vE '\.(png|jpg|jpeg|gif|svg|ico|lock|woff2?)$|pnpm-lock\.yaml$' || true)
if ((${#src_files[@]})); then
  # 4b. Literal private keys / mnemonics assigned in code or config.
  KEY_PATTERN='(PRIVATE_KEY|privateKey|private_key|MNEMONIC|mnemonic|seedPhrase)["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"'`]?(0x)?[0-9a-fA-F]{64}|(MNEMONIC|mnemonic|seedPhrase)["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"'`][a-z]+( [a-z]+){11,}'
  hits=$(grep -HnE "$KEY_PATTERN" "${src_files[@]}" 2>/dev/null | grep -v 'secret-ok:' || true)
  [[ -n "$hits" ]] && report "Rule 4" "literal private key / mnemonic (load from env or secret manager)" "$hits"

  # 4c. RPC URLs with embedded API keys.
  RPC_PATTERN='(alchemy\.com/v2/|infura\.io/v3/|quiknode\.pro/|ankr\.com/[a-z_]+/|blastapi\.io/)[A-Za-z0-9_-]{16,}'
  hits=$(grep -HnE "$RPC_PATTERN" "${src_files[@]}" 2>/dev/null | grep -v 'secret-ok:' || true)
  [[ -n "$hits" ]] && report "Rule 4" "RPC URL with an embedded API key (use RPC_URLS_<chainId> env vars)" "$hits"
fi

# ---------------------------------------------------------------- Rule 6
# User key material must never appear in API schemas, DB schema or FE forms.
mapfile -t custody_files < <(list_files packages/db apps/api/src apps/web/src packages/shared | grep -E '\.(ts|tsx|prisma)$' || true)
if ((${#custody_files[@]})); then
  CUSTODY_PATTERN='\b(seedPhrase|mnemonic|userPrivateKey|walletPrivateKey|secretRecoveryPhrase)\b'
  hits=$(grep -HnEi "$CUSTODY_PATTERN" "${custody_files[@]}" | grep -v 'secret-ok:' || true)
  [[ -n "$hits" ]] && report "Rule 6" "user key-material field in API/DB/UI code (platform is non-custodial)" "$hits"
fi

# ---------------------------------------------------------------- Rule 7 (P7.5)
# 7a. SQL: Prisma model queries or tagged $queryRaw templates (parameterized). The *Unsafe variants take a
#     plain string and are allowed only in tests (throwaway schema setup).
mapfile -t ts_files < <(list_files apps packages tools e2e | grep -E '\.(ts|tsx)$' | grep -vE '(\.test\.tsx?|/test/|/generated/)' || true)
if ((${#ts_files[@]})); then
  hits=$(grep -HnE '\$(queryRawUnsafe|executeRawUnsafe)\b' "${ts_files[@]}" | grep -v 'sql-ok:' || true)
  [[ -n "$hits" ]] && report "Rule 7" "string-built SQL outside tests (use Prisma or tagged \$queryRaw templates)" "$hits"
  # 7b. Code injection sinks.
  hits=$(grep -HnE '(^|[^.[:alnum:]_])eval\(|new Function\(|dangerouslySetInnerHTML' "${ts_files[@]}" | grep -v 'sink-ok:' || true)
  [[ -n "$hits" ]] && report "Rule 7" "code-injection sink (eval / new Function / dangerouslySetInnerHTML)" "$hits"
fi

if ((fail)); then
  echo "Golden-rules check FAILED. See docs/engineering-rules.md."
  exit 1
fi
echo "✓ Golden-rules check passed (rules 1, 4, 6, 7 automated; 2, 3, 5 enforced by tests & review)."
