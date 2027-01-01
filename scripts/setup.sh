#!/usr/bin/env bash
set -euo pipefail

mode=${1:-setup}
case $mode in
  setup|--provision|--activate|--idle) ;;
  *) echo "Unknown setup mode: $mode" >&2; exit 1 ;;
esac
if [[ $mode != --idle ]]; then
  node_version=$(node -p 'process.versions.node')
  npm_version=$(npm --version)
  if (( ${node_version%%.*} < 26 || ${npm_version%%.*} < 12 )); then
    echo "Tau needs Node.js 26+ and npm 12+ for development (found Node.js $node_version, npm $npm_version)." >&2
    echo 'Install Node.js 26 or newer, then run npm install --global npm@12.' >&2
    exit 1
  fi
fi

# Include npm's hidden lockfile so manual installs also invalidate the stamp.
fingerprint() {
  node -e '
    const fs = require("node:fs");
    const hash = require("node:crypto").createHash("sha256");
    hash.update(JSON.stringify([process.version, process.platform, process.arch, process.argv[1]]));
    for (const file of ["package.json", "package-lock.json", ".npmrc", "node_modules/.package-lock.json"]) {
      if (file === ".npmrc" && !fs.existsSync(file)) continue;
      hash.update(file).update(fs.readFileSync(file));
    }
    console.log(hash.digest("hex"));
  ' "$npm_version"
}

checkout=$(pwd -P)
prepare() {
  local root=$1
  # A branch change can remove a package or replace an ancestor with a symlink.
  if [[ $mode == --activate || $mode == --idle ]]; then
    [[ -f $root/package.json && -f $root/package-lock.json ]] || return 0
  fi
  cd -P "$root"
  if [[ $PWD != "$root" || -L node_modules ]]; then
    echo "Refusing to manage dependencies through a symlink: $root" >&2
    return 1
  fi

  if [[ $mode == --idle ]]; then
    rm -rf node_modules
    return
  fi

  local stamp=node_modules/.tau-install tool=biome
  if [[ $root != "$checkout" ]]; then tool=vite; fi
  # Activation can reuse a full install, but provisioning needs approved scripts to have run.
  if [[ $mode == --activate && -f $stamp.no-scripts ]]; then stamp+=.no-scripts; fi
  if [[ $mode != setup && -f $stamp && ! -L $stamp && -f node_modules/.package-lock.json &&
        -x node_modules/.bin/tsc && -x node_modules/.bin/$tool ]] &&
      fingerprint | cmp -s - "$stamp"; then
    return 0
  fi

  rm -f node_modules/.tau-install{,.no-scripts}
  local args=(ci --strict-allow-scripts --include=dev)
  if [[ $mode != setup ]]; then args+=(--prefer-offline --no-audit --no-fund); fi
  if [[ $mode == --activate ]]; then
    args+=(--ignore-scripts)
    stamp=node_modules/.tau-install.no-scripts
  fi
  npm "${args[@]}"
  fingerprint > "$stamp"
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
