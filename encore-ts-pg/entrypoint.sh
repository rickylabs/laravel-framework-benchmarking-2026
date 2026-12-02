#!/bin/sh
set -eu

if [ "${1:-serve}" = "migrate" ] || [ "$*" = "npx tsx migrate.ts" ]; then
  exec node /workspace/dist/migrate.mjs
fi

if [ "$#" -gt 0 ] && [ "$1" != "serve" ]; then
  exec "$@"
fi

if [ -n "${DATABASE_URL:-}" ] || [ -n "${DB_HOST:-}" ] || [ -n "${DB_MAX_CONNECTIONS:-}" ]; then
  DB_MAX="${DB_MAX_CONNECTIONS:-20}"
  DB_USER="${DB_USERNAME:-postgres}"
  DB_PASS="${DB_PASSWORD:-}"
  DB_NAME="${DB_DATABASE:-chirper}"
  PG_HOST="${DB_HOST:-postgres}"
  PG_PORT="${DB_PORT:-5432}"

  if [ -n "${DATABASE_URL:-}" ]; then
    rest="${DATABASE_URL#*://}"
    query_stripped="${rest%%\?*}"
    case "$query_stripped" in
      */*)
        authority="${query_stripped%%/*}"
        DB_NAME="${query_stripped#*/}"
        ;;
      *)
        authority="$query_stripped"
        ;;
    esac
    case "$authority" in
      *@*)
        creds="${authority%@*}"
        hostport="${authority#*@}"
        case "$creds" in
          *:*)
            DB_USER="${creds%%:*}"
            DB_PASS="${creds#*:}"
            ;;
          *)
            DB_USER="$creds"
            DB_PASS=""
            ;;
        esac
        ;;
      *)
        hostport="$authority"
        ;;
    esac
    case "$hostport" in
      *:*)
        PG_HOST="${hostport%%:*}"
        PG_PORT="${hostport#*:}"
        ;;
      *)
        PG_HOST="$hostport"
        ;;
    esac
  fi

  export ENCORE_RUNTIME_DB_PASSWORD="${DB_PASS}"
  cat >/tmp/infra.config.json <<EOF
{
  "metadata": {
    "app_id": "chirper-encore-ts-pg",
    "env_name": "production",
    "env_type": "production",
    "cloud": "local",
    "base_url": "http://localhost:${PORT:-8080}"
  },
  "sql_servers": [
    {
      "host": "${PG_HOST}:${PG_PORT}",
      "tls_config": {
        "disabled": true
      },
      "databases": {
        "chirper": {
          "name": "${DB_NAME}",
          "max_connections": ${DB_MAX},
          "min_connections": 2,
          "username": "${DB_USER}",
          "password": { "\$env": "ENCORE_RUNTIME_DB_PASSWORD" }
        }
      }
    }
  ],
  "secrets": null,
  "log_config": "warn",
  "worker_threads": 1,
  "hosted_services": ["chirps"],
  "hosted_gateways": ["api-gateway"],
  "cors": {}
}
EOF
  export ENCORE_INFRA_CONFIG_PATH=/tmp/infra.config.json
fi

exec node --enable-source-maps /workspace/.encore/build/combined/combined/main.mjs
