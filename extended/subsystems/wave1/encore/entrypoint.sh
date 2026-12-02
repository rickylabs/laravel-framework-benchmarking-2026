#!/bin/sh
set -eu

ulimit -n "$(ulimit -Hn)" >/dev/null 2>&1 || true

TRACK="${WAVE1_TRACK:-s9}"
CMD="${1:-serve}"

resolve_track_dir() {
  case "$TRACK" in
    s4)
      if [ "${QUEUE_BACKEND:-postgres}" = "redis" ]; then
        echo "s4-redis"
      else
        echo "s4-postgres"
      fi
      ;;
    s7)
      echo "s7-streams"
      ;;
    s9)
      if [ "${DB_ENGINE:-}" = "mysql" ] || [ "${ORM_MODE:-}" = "raw" ] || printf '%s' "${DATABASE_URL:-}" | grep -qi '^mysql'; then
        echo "s9-mysql"
      else
        echo "s9-pg"
      fi
      ;;
    *)
      echo "Unsupported WAVE1_TRACK=${TRACK} in Encore runtime" >&2
      exit 1
      ;;
  esac
}

TRACK_DIR="$(resolve_track_dir)"
APP_DIR="/workspace/${TRACK_DIR}"

if [ "${WAVE1_COMMAND:-}" = "migrate" ] || [ "$CMD" = "migrate" ]; then
  if [ ! -f "${APP_DIR}/dist/migrate.mjs" ]; then
    echo "No migrate entrypoint for ${TRACK_DIR}" >&2
    exit 1
  fi
  cd "${APP_DIR}"
  exec node "${APP_DIR}/dist/migrate.mjs"
fi

if [ "$#" -gt 0 ] && [ "$1" != "serve" ]; then
  exec "$@"
fi

PORT_VAL="${PORT:-8000}"
LOG_CFG="${LOG_LEVEL:-warn}"
if [ "$LOG_CFG" = "warning" ]; then
  LOG_CFG="warn"
fi

export ENCORE_RUNTIME_LOG="$LOG_CFG"
export ENCORE_LOG="$LOG_CFG"
export ENCORE_LISTEN_ADDR="0.0.0.0:${PORT_VAL}"
export WAVE1_RUNTIME="1"

write_no_db_infra_config() {
  SERVICE_NAME="$1"
  cat >/tmp/infra.config.json <<EOF
{
  "metadata": {
    "app_id": "wave1-encore-${TRACK_DIR}",
    "env_name": "production",
    "env_type": "production",
    "cloud": "local",
    "base_url": "http://localhost:${PORT_VAL}"
  },
  "secrets": null,
  "log_config": "${LOG_CFG}",
  "worker_threads": 1,
  "graceful_shutdown": {
    "total": 2,
    "shutdown_hooks": 1,
    "handlers": 1
  },
  "service_discovery": {
    "${SERVICE_NAME}": {
      "base_url": "http://localhost:${PORT_VAL}"
    }
  },
  "hosted_services": ["${SERVICE_NAME}"],
  "hosted_gateways": [],
  "cors": {}
}
EOF
}

write_pg_infra_config() {
  SERVICE_NAME="$1"
  DB_MAX="${DB_POOL_SIZE:-${DB_MAX_CONNECTIONS:-25}}"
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

  export ENCORE_RUNTIME_DB_PASSWORD="$DB_PASS"
  cat >/tmp/infra.config.json <<EOF
{
  "metadata": {
    "app_id": "wave1-encore-${TRACK_DIR}",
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
          "min_connections": 2,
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
  "service_discovery": {
    "${SERVICE_NAME}": {
      "base_url": "http://localhost:${PORT_VAL}"
    }
  },
  "hosted_services": ["${SERVICE_NAME}"],
  "hosted_gateways": [],
  "cors": {}
}
EOF
}

case "$TRACK_DIR" in
  s4-postgres)
    write_pg_infra_config "s4"
    ;;
  s4-redis)
    write_no_db_infra_config "s4"
    ;;
  s7-streams)
    write_no_db_infra_config "s7"
    ;;
  s9-pg)
    write_pg_infra_config "s9"
    ;;
  s9-mysql)
    write_no_db_infra_config "s9"
    ;;
esac

export ENCORE_APP_META_PATH="${APP_DIR}/meta"
export ENCORE_INFRA_CONFIG_PATH=/tmp/infra.config.json
cd "${APP_DIR}"
exec node --enable-source-maps "${APP_DIR}/.encore/build/combined/combined/main.mjs"
