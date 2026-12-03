#!/usr/bin/env bash
set -euo pipefail
export DOCKER_HOST="tcp://framework-bench-dind:2375"
cleanup() {
  local cids nids
  cids="$(docker ps -aq --filter name=spike-flyleaf- 2>/dev/null || true)"
  if [ -n "$cids" ]; then docker rm -f $cids >/dev/null 2>&1 || true; fi
  nids="$(docker network ls -q --filter name=spike-flyleaf- 2>/dev/null || true)"
  if [ -n "$nids" ]; then docker network rm $nids >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
cd /home/agent/projects/laravel-framework-benchmarking-2026/extended/spikes/fly-leaf-ant/bench
exec /home/agent/projects/laravel-framework-benchmarking-2026/extended/spikes/with-bench-lock.sh \
  deno run --no-lock --config deno-runner.json --allow-all run-bench.ts "$@"
