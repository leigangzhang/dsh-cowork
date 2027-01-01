#!/bin/bash
# Build the plugin from the repo's own devDependencies.
#
# Host types and the esbuild binary come from package-lock-managed
# devDependencies, so a fresh clone can build without a local DSH source
# checkout or an installed DSH app.
#
# Usage: bash scripts/build/build.sh [--no-emit]   (--no-emit = typecheck only)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

if [ "${1:-}" = "--no-emit" ]; then
  ./node_modules/.bin/tsc -p tsconfig.json --noEmit
  ./node_modules/.bin/tsc -p tsconfig.client.json --noEmit
  exit 0
fi

exec node scripts/build/build-artifact.mjs "$@"
