#!/bin/sh
# Install the packed archive by copy into a throwaway OpenClaw profile and inspect it with the
# real loader. Never touches the default profile. Usage: sh scripts/verify-install.sh <archive.tgz>
set -eu
cd "$(dirname "$0")/.."
archive=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
OC=${OPENCLAW_PACKAGE:-$(ls -d "$HOME"/.openclaw/runtime/*/lib/node_modules/openclaw | tail -1)}
profile=compat-pack-check
state=$HOME/.openclaw-$profile
rm -rf "$state"
oc() { env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" OPENCLAW_PROFILE=$profile OPENCLAW_STATE_DIR="$state" \
  OPENCLAW_CONFIG_PATH="$state/openclaw.json" OPENCLAW_GATEWAY_PORT=18797 node "$OC/openclaw.mjs" "$@"; }
oc plugins install "$archive" --force --accept-capabilities
oc plugins inspect github-copilot-compat --runtime --json | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const d=JSON.parse(s),p=d.plugin;
console.log(JSON.stringify({status:p.status,providerIds:p.providerIds,source:p.source.replace(process.env.HOME,"~"),installSource:p.trust?.installSource,diagnostics:(d.diagnostics||[]).length}));
process.exit(p.status==="loaded"&&p.providerIds.includes("github-copilot-compat")?0:1);});'
