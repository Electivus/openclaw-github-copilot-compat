#!/bin/sh
# Bundle index.ts and src/ into dist/index.js. OpenClaw's SDK stays external: the host provides it.
# BUN defaults to the bun shipped with the installed OpenClaw runtime.
set -eu
cd "$(dirname "$0")/.."
BUN=${BUN:-$(ls -d "$HOME"/.openclaw/runtime/*/bin/bun 2>/dev/null | tail -1)}
[ -x "$BUN" ] || { echo "bun not found; set BUN=/path/to/bun" >&2; exit 1; }
rm -rf dist
"$BUN" build ./index.ts --outdir dist --target node --format esm \
  --external openclaw --external "openclaw/*" --external openai --external "openai/*"
test -s dist/index.js
echo "built dist/index.js ($(wc -c < dist/index.js | tr -d ' ') bytes)"
