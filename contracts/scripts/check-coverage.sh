#!/usr/bin/env bash
# Phase 4 DoD: ≥ 95% line coverage on the executor, factory, adapters and flash modules (forge coverage).
set -euo pipefail
cd "$(dirname "$0")/.."
min=95
report=$(forge coverage --report summary --no-match-coverage "(test/|test-foundry/|probes/)")
echo "$report" | grep -E '^\| (src|Total)'
fail=0
while IFS='|' read -r _ file lines _; do
  file=$(echo "$file" | xargs)
  [[ "$file" == src/* ]] || continue
  pct=$(echo "$lines" | grep -oE '^[ ]*[0-9.]+' | xargs || true)
  if awk -v p="$pct" -v m="$min" 'BEGIN { exit !(p < m) }'; then
    echo "✗ $file: ${pct}% lines < ${min}%"
    fail=1
  fi
done <<< "$report"
if ((fail)); then exit 1; fi
echo "✓ every contract ≥ ${min}% line coverage"
