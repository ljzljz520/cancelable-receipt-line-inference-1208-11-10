#!/usr/bin/env bash
# Build the optional malloc_trim addon. It is purely an optimization: if the
# toolchain or glibc headers are missing, the server runs fine without it.
set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v gcc >/dev/null 2>&1; then
  echo "gcc not found — skipping native addon (trim will be a no-op)"
  exit 0
fi

NODE_INC="$(dirname "$(node -e 'process.stdout.write(process.execPath)')")/../include/node"
if [ ! -f "$NODE_INC/node_api.h" ]; then
  NODE_INC="/usr/local/include/node"
fi

if [ ! -f "$NODE_INC/node_api.h" ]; then
  echo "node headers not found — skipping native addon"
  exit 0
fi

gcc -shared -fPIC -I"$NODE_INC" -o native/trim.node native/trim.c
echo "built native/trim.node"
