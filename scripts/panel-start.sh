#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "Lintel startup failed: this repository runs on Bun and requires Node.js/npm to launch Bun." >&2
  echo "Install Node.js/npm in the panel image, then run: npm install --include=dev" >&2
  exit 1
fi

if [[ ! -d node_modules ]]; then
  echo "Lintel startup failed: dependencies are not installed in $ROOT_DIR/node_modules." >&2
  echo "Run this once from the repository directory: npm install --include=dev" >&2
  exit 1
fi

if command -v bun >/dev/null 2>&1; then
  exec bun run start
fi

exec npx --yes bun run start
