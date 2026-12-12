#!/usr/bin/env bash
set -euo pipefail

mode=${1:-setup}
if [[ $mode != --idle ]]; then
  node_version=$(node -p 'process.versions.node')
  npm_version=$(npm --version)
  if (( ${node_version%%.*} < 26 || ${npm_version%%.*} < 12 )); then
    echo "Tau needs Node.js 26+ and npm 12+ for development (found Node.js $node_version, npm $npm_version)." >&2
    echo 'Install Node.js 26 or newer, then run npm install --global npm@12.' >&2
    exit 1
  fi
fi

checkout=$(pwd -P)
prepare() {
  local root=$1
  # A branch change can remove a package or replace an ancestor with a symlink.
  if [[ $mode != setup && ! -f $root/package.json ]]; then return 0; fi
  cd -P "$root"
  if [[ $PWD != "$root" || -L node_modules ]]; then
    echo "Refusing to manage dependencies through a symlink: $root" >&2
    return 1
  fi

  case $mode in
    setup) npm ci --strict-allow-scripts ;;
    --activate) npm ci --strict-allow-scripts --ignore-scripts ;;
    --idle) rm -rf node_modules ;;
    *) echo "Unknown setup mode: $mode" >&2; return 1 ;;
  esac
}

pids=()
for root in "$checkout" "$checkout/src/diff_tool/app"; do
  prepare "$root" &
  pids+=("$!")
done

# Wait for both installs even if one fails, so a retry never races the first run.
status=0
for pid in "${pids[@]}"; do
  wait "$pid" || status=1
done
exit "$status"
