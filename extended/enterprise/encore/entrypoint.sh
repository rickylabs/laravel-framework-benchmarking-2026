#!/bin/sh
set -eu

ulimit -n "$(ulimit -Hn)" >/dev/null 2>&1 || true

CMD="${1:-serve-chirps}"

case "$CMD" in
  migrate)
    exec node /workspace/dist/migrate.mjs v1
    ;;
  migrate-v2)
    exec node /workspace/dist/migrate.mjs v2
    ;;
  serve-chirps|serve-bff)
    ;;
  *)
    exec "$@"
    ;;
esac

DB_MAX="${DB_MAX_CONNECTIONS:-20}"
DB_USER="${DB_USERNAME:-postgres}"
DB_PASS="${DB_PASSWORD:-postgres}"
DB_NAME="${DB_DATABASE:-chirper}"
PG_HOST="${DB_HOST:-db}"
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

LOG_CFG="${LOG_LEVEL:-warn}"
if [ "$LOG_CFG" = "warning" ]; then
  LOG_CFG="warn"
fi
export ENCORE_RUNTIME_LOG="$LOG_CFG"
export ENCORE_LOG="$LOG_CFG"
export ENCORE_RUNTIME_DB_PASSWORD="$DB_PASS"

PORT_VAL="${PORT:-8000}"
export ENCORE_LISTEN_ADDR="0.0.0.0:${PORT_VAL}"

if [ "$CMD" = "serve-chirps" ]; then
  export ENCORE_ROLE="chirps"
  export SERVICE_NAME="${SERVICE_NAME:-chirps-service}"
  HOSTED_SERVICES='["chirps","health"]'
  SERVICE_DISCOVERY="{\"chirps\":{\"base_url\":\"http://localhost:${PORT_VAL}\"},\"health\":{\"base_url\":\"http://localhost:${PORT_VAL}\"},\"feed-bff\":{\"base_url\":\"http://feed-bff:8000\"}}"
else
  export ENCORE_ROLE="bff"
  export SERVICE_NAME="${SERVICE_NAME:-feed-bff}"
  HOSTED_SERVICES='["feed-bff","health"]'
  CHIRPS_URL="${CHIRPS_SERVICE_URL:-http://proxy:8001}"
  SERVICE_DISCOVERY="{\"chirps\":{\"base_url\":\"${CHIRPS_URL}\"},\"feed-bff\":{\"base_url\":\"http://localhost:${PORT_VAL}\"},\"health\":{\"base_url\":\"http://localhost:${PORT_VAL}\"}}"
fi

cat >/tmp/infra.config.json <<EOF
{
  "metadata": {
    "app_id": "chirper-enterprise-encore",
    "env_name": "production",
    "env_type": "production",
    "cloud": "local",
    "base_url": "http://localhost:${PORT_VAL}"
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
          "min_connections": 4,
          "username": "${DB_USER}",
          "password": { "\$env": "ENCORE_RUNTIME_DB_PASSWORD" }
        }
      }
    }
  ],
  "secrets": null,
  "log_config": "${LOG_CFG}",
  "worker_threads": 1,
  "graceful_shutdown": {
    "total": 2,
    "shutdown_hooks": 1,
    "handlers": 1
  },
  "service_discovery": ${SERVICE_DISCOVERY},
  "hosted_services": ${HOSTED_SERVICES},
  "hosted_gateways": [],
  "cors": {}
}
EOF

export ENCORE_INFRA_CONFIG_PATH=/tmp/infra.config.json
exec node --enable-source-maps /workspace/.encore/build/combined/combined/main.mjs
