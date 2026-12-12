#!/usr/bin/env bash
set -euo pipefail

node_version=$(node -p 'process.versions.node')
npm_version=$(npm --version)
if (( ${node_version%%.*} < 26 || ${npm_version%%.*} < 12 )); then
  echo "Tau needs Node.js 26+ and npm 12+ for development (found Node.js $node_version, npm $npm_version)." >&2
  echo 'Install Node.js 26 or newer, then run npm install --global npm@12.' >&2
  exit 1
fi

npm ci --strict-allow-scripts &
root_install=$!
npm ci --strict-allow-scripts --prefix src/diff_tool/app &
app_install=$!

# Wait for both installs even if one fails, so a retry never races the first run.
status=0
wait "$root_install" || status=1
wait "$app_install" || status=1
exit "$status"
