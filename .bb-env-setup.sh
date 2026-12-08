#!/usr/bin/env bash
set -euo pipefail

fail() {
  printf 'bb-env-setup: %s\n' "$1" >&2
  exit 1
}

if [[ -L "package.json" || ! -f "package.json" ]]; then
  fail "missing required regular file package.json in $PWD"
fi

if [[ -L "package-lock.json" || ! -f "package-lock.json" ]]; then
  fail "missing required regular file package-lock.json in $PWD"
fi

for competing_lock in pnpm-lock.yaml yarn.lock bun.lock bun.lockb npm-shrinkwrap.json; do
  if [[ -e "$competing_lock" || -L "$competing_lock" ]]; then
    fail "ambiguous lockfile detected ($competing_lock); expected only package-lock.json"
  fi
done

if [[ -L "node_modules" ]]; then
  fail "refusing symlinked node_modules destination before install"
fi

if [[ -e "node_modules" && ! -d "node_modules" ]]; then
  fail "refusing non-directory node_modules destination before install"
fi

if ! command -v npm >/dev/null 2>&1; then
  fail "npm executable not found in PATH"
fi

# Preserve local devDependencies and plugin SDK even if production env or npmrc flags are set.
unset NODE_ENV npm_config_production NPM_CONFIG_PRODUCTION npm_config_omit NPM_CONFIG_OMIT npm_config_only NPM_CONFIG_ONLY

exec npm ci --prefer-offline --no-audit --no-fund --include=dev
