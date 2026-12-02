#!/bin/sh
set -eu

if [ "${1:-serve}" = "migrate" ]; then
  exec node dist/migrate.js
fi

if [ "$#" -gt 0 ] && [ "$1" != "serve" ]; then
  exec "$@"
fi

export HOSTNAME="0.0.0.0"
export PORT="${PORT:-8000}"

exec node server.js
