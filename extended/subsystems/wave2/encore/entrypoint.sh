#!/bin/sh
set -eu

ulimit -n "$(ulimit -Hn)" >/dev/null 2>&1 || true

TRACK="${WAVE2_TRACK:-s2}"
CMD="${1:-serve}"

case "$TRACK" in
  s2)
    TRACK_DIR="s2-bff"
    SERVICE_NAME="s2"
    ;;
  s8)
    TRACK_DIR="s8-auth"
    SERVICE_NAME="s8"
    ;;
  *)
    echo "Unsupported WAVE2_TRACK=${TRACK} in Encore runtime" >&2
    exit 1
    ;;
esac

if [ "$#" -gt 0 ] && [ "$1" != "serve" ]; then
  exec "$@"
fi

APP_DIR="/workspace/${TRACK_DIR}"
PORT_VAL="${PORT:-8000}"
LOG_CFG="${LOG_LEVEL:-warn}"
if [ "$LOG_CFG" = "warning" ]; then
  LOG_CFG="warn"
fi

export ENCORE_RUNTIME_LOG="$LOG_CFG"
export ENCORE_LOG="$LOG_CFG"
export ENCORE_LISTEN_ADDR="0.0.0.0:${PORT_VAL}"
export WAVE2_RUNTIME="1"

cat >/tmp/infra.config.json <<EOF
{
  "metadata": {
    "app_id": "wave2-encore-${TRACK_DIR}",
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

export ENCORE_APP_META_PATH="${APP_DIR}/meta"
export ENCORE_INFRA_CONFIG_PATH=/tmp/infra.config.json
cd "${APP_DIR}"
exec node --enable-source-maps "${APP_DIR}/.encore/build/combined/combined/main.mjs"
