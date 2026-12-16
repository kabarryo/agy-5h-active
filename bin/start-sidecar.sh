#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

NODE_BIN=""
for candidate in \
  "$(command -v node 2>/dev/null || true)" \
  "/opt/homebrew/bin/node" \
  "/usr/local/bin/node" \
  "${HOME}/.volta/bin/node" \
  "${HOME}/.fnm/current/bin/node"; do
  if [ -n "${candidate}" ] && [ -x "${candidate}" ]; then
    NODE_BIN="${candidate}"
    break
  fi
done

if [ -z "${NODE_BIN}" ]; then
  echo "[5h-active:sidecar] Could not find node executable in PATH or standard macOS locations." >&2
  exit 1
fi

export NODE_USE_ENV_PROXY=1
exec "${NODE_BIN}" "${PLUGIN_ROOT}/dist/sidecar.cjs" "$@"
