#!/bin/sh
set -eu

ulimit -n "$(ulimit -Hn)" >/dev/null 2>&1 || true

CMD="${1:-serve}"

if [ "${WAVE3_COMMAND:-}" = "migrate" ] || [ "$CMD" = "migrate" ]; then
  exec node dist/migrate.js
fi

if [ "$#" -gt 0 ] && [ "$1" != "serve" ]; then
  exec "$@"
fi

exec node dist/main.js
