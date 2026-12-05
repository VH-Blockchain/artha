#!/usr/bin/env bash
# Render every Mermaid block tagged with  <!-- diagram: <name> -->  in a markdown
# file to docs/diagrams/<name>.svg (and .png with --png). Also acts as a syntax
# check: exits non-zero if any diagram fails to parse.
#
# Usage:
#   ./scripts/render-diagrams.sh                 # docs/architecture.md → SVG
#   ./scripts/render-diagrams.sh --png           # also PNG (for slides)
#   ./scripts/render-diagrams.sh --check         # validate only, write nothing
#   SRC=docs/other.md ./scripts/render-diagrams.sh
#
# Requires Node 18+. Uses MMDC if set, else `npx @mermaid-js/mermaid-cli`.
# If Chrome is installed, set PUPPETEER_EXECUTABLE_PATH to skip Chromium download.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${SRC:-docs/architecture.md}"
OUT_DIR="$ROOT/docs/diagrams"
PNG=0; CHECK=0
for a in "$@"; do
  case "$a" in
    --png) PNG=1 ;;
    --check) CHECK=1 ;;
    *) echo "unknown arg: $a" >&2; exit 2 ;;
  esac
done

MMDC_CMD=(${MMDC:-npx -y @mermaid-js/mermaid-cli@12})
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

# Puppeteer in containers/CI often needs --no-sandbox.
echo '{"args":["--no-sandbox","--disable-setuid-sandbox"]}' > "$TMP/puppeteer.json"

# Extract tagged blocks → $TMP/<name>.mmd
awk -v dir="$TMP" '
  /<!-- diagram: [a-z0-9-]+ -->/ { match($0, /diagram: [a-z0-9-]+/); name = substr($0, RSTART + 9, RLENGTH - 9); next }
  name != "" && /^```mermaid/    { file = dir "/" name ".mmd"; inblock = 1; next }
  inblock && /^```/              { inblock = 0; name = ""; close(file); next }
  inblock                        { print > file }
' "$ROOT/$SRC"

shopt -s nullglob
files=("$TMP"/*.mmd)
((${#files[@]})) || { echo "no tagged diagrams found in $SRC"; exit 1; }

[[ $CHECK -eq 1 ]] || mkdir -p "$OUT_DIR"
fail=0
for f in "${files[@]}"; do
  name="$(basename "$f" .mmd)"
  target="$OUT_DIR/$name.svg"; [[ $CHECK -eq 1 ]] && target="$TMP/$name.svg"
  if "${MMDC_CMD[@]}" -q -p "$TMP/puppeteer.json" -i "$f" -o "$target" -b white >"$TMP/$name.log" 2>&1; then
    echo "✓ $name"
    if [[ $PNG -eq 1 && $CHECK -eq 0 ]]; then
      "${MMDC_CMD[@]}" -q -p "$TMP/puppeteer.json" -i "$f" -o "$OUT_DIR/$name.png" -b white -s 2 >/dev/null 2>&1 || echo "  (png failed)"
    fi
  else
    echo "✗ $name"; sed 's/^/    /' "$TMP/$name.log" | head -20; fail=1
  fi
done

((fail)) && { echo "Diagram rendering FAILED"; exit 1; }
echo "${#files[@]} diagram(s) OK${CHECK:+}"
