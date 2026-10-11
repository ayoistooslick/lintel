#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${LINTEL_DATA_DIR:-.lintel-data}"
if [[ "$DATA_DIR" != /* ]]; then DATA_DIR="$(pwd)/$DATA_DIR"; fi
BIN_DIR="$DATA_DIR/.bin"
mkdir -p "$BIN_DIR"
if [[ ! -x "$BIN_DIR/uv" ]]; then
  curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR="$BIN_DIR" sh
fi
export LINTEL_UV_PATH="$BIN_DIR/uv"
export UV_PYTHON_DOWNLOADS=manual
"$LINTEL_UV_PATH" python install "${LINTEL_PYTHON_VERSION:-3.11}" >/dev/null
bun run build:web
exec bun src/server/index.ts
