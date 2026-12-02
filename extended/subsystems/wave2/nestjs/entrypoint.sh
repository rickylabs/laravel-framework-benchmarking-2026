#!/bin/sh
set -eu

ulimit -n "$(ulimit -Hn)" >/dev/null 2>&1 || true

if [ "$#" -gt 0 ] && [ "$1" != "serve" ]; then
  exec "$@"
fi

exec node dist/main.js
