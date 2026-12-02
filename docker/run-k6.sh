#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 2 ]; then
  printf 'Usage: %s <base-url> <steady|ramp|ceiling|smoke> [k6 flags...]\n' "$0" >&2
  exit 2
fi

base_url="$1"
profile="$2"
shift 2

case "$base_url" in
  http://*|https://*) ;;
  *) printf 'BASE_URL must start with http:// or https://\n' >&2; exit 2 ;;
esac

case "$profile" in
  steady|ramp)
    script_src="/scripts/benchmark.js"
    extra_env=(--env "PROFILE=$profile")
    ;;
  ceiling)
    script_src="/scripts/benchmark-ceiling.js"
    extra_env=()
    ;;
  smoke)
    script_src="/scripts/benchmark-smoke.js"
    extra_env=()
    ;;
  *)
    printf 'Unknown profile: %s\n' "$profile" >&2
    exit 2
    ;;
esac

mkdir -p /results
cd /results

if ! ulimit -n 65536 2>/dev/null; then
  printf 'Could not set ulimit -n 65536; using %s\n' "$(ulimit -n)" >&2
fi

cp "$script_src" /results/benchmark.js
printf '{}\n' > /results/k6-config.json
k6 version > /results/k6-version.txt
date -u +%Y-%m-%dT%H:%M:%S.%3NZ > /results/start-utc.txt

status=0
env -i PATH="$PATH" HOME=/tmp TMPDIR=/tmp \
  K6_WEB_DASHBOARD=true K6_WEB_DASHBOARD_PORT=-1 K6_WEB_DASHBOARD_PERIOD=1s \
  K6_WEB_DASHBOARD_EXPORT="/results/report.html" \
  k6 run --config /results/k6-config.json --include-system-env-vars=false \
  --quiet --no-color --log-output none --summary-mode full \
  --summary-trend-stats 'avg,min,med,max,p(50),p(90),p(95),p(99),p(99.9)' \
  --out json=/results/samples.json.gz \
  "$@" --env "BASE_URL=$base_url" "${extra_env[@]}" \
  /results/benchmark.js > /results/summary.txt || status=$?

date -u +%Y-%m-%dT%H:%M:%S.%3NZ > /results/end-utc.txt
exit "$status"
