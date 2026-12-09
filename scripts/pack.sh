#!/bin/sh
# Build, then pack a copy-installable archive: plugins install <archive> accepts it.
# Usage: sh scripts/pack.sh [output.tgz]   (default: .scratch/github-copilot-compat-<version>.tgz)
set -eu
cd "$(dirname "$0")/.."
sh scripts/build.sh
version=$(node -p 'require("./package.json").version')
out=${1:-.scratch/github-copilot-compat-$version.tgz}
mkdir -p "$(dirname "$out")"
rm -f "$out"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/package"
cp -R dist index.ts src openclaw.plugin.json package.json README.md LICENSE "$stage/package/"
# ustar without a global PAX header and without macOS AppleDouble files.
(cd "$stage" && COPYFILE_DISABLE=1 tar --format ustar -czf - package) > "$out"
echo "packed $out"
