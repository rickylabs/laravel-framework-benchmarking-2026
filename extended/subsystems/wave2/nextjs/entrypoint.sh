#!/bin/sh
set -eu

ulimit -n "$(ulimit -Hn)" >/dev/null 2>&1 || true

if [ "$#" -gt 0 ] && [ "$1" != "serve" ]; then
  exec "$@"
fi

export HOSTNAME="0.0.0.0"
export PORT="${PORT:-8000}"

exec node server.js
