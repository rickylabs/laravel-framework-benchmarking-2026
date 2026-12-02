#!/bin/sh
set -eu

if [ "${1:-serve}" = "migrate" ] || [ "$*" = "npx tsx migrate.ts" ]; then
  exec node /workspace/dist/migrate.mjs
fi

if [ "$#" -gt 0 ] && [ "$1" != "serve" ]; then
  exec "$@"
fi

exec node --enable-source-maps /workspace/.encore/build/combined/combined/main.mjs
