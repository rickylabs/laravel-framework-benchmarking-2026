#!/bin/sh
set -eu

if [ "${1:-serve}" = "migrate" ]; then
  exec node dist/migrate.js
fi

if [ "$#" -gt 0 ] && [ "$1" != "serve" ]; then
  exec "$@"
fi

exec node dist/main.js
