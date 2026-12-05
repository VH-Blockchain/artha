# Sourced by every git hook (husky runs hooks with `sh -e`, i.e. dash on Ubuntu).
# Git uses the shell's default Node, which may be older than this repo needs
# (.nvmrc = 24; lint-staged/commitlint need >= 22.22). nvm.sh is bash-oriented and
# fails under `sh -e`, so instead put the newest installed Node matching .nvmrc on PATH.
_repo_root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
_want="$(tr -d ' v\r\n' < "$_repo_root/.nvmrc" 2>/dev/null || true)"
_nvm_dir="${NVM_DIR:-$HOME/.nvm}"
if [ -n "$_want" ] && [ -d "$_nvm_dir/versions/node" ]; then
  _bin="$(ls -d "$_nvm_dir/versions/node/v$_want".* 2>/dev/null | sort -V | tail -n 1)"
  if [ -n "$_bin" ] && [ -x "$_bin/bin/node" ]; then
    PATH="$_bin/bin:$PATH"
    export PATH
  fi
fi
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=22)?0:1)' 2>/dev/null || {
  echo "✖ git hook needs Node >= 22.22 (found $(node -v 2>/dev/null || echo none)). Run: nvm install && nvm use" >&2
  exit 1
}
unset _repo_root _want _nvm_dir _bin
