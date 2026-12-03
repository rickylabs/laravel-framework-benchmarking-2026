#!/usr/bin/env bash
set -euo pipefail

export DOCKER_HOST="tcp://framework-bench-dind:2375"

cleanup() {
  local ids
  ids=$(docker ps -aq --filter "name=spike-prisma8" || true)
  if [ -n "$ids" ]; then
    docker rm -f $ids >/dev/null 2>&1 || true
  fi
  local nets
  nets=$(docker network ls -q --filter "name=spike-prisma8" || true)
  if [ -n "$nets" ]; then
    docker network rm $nets >/dev/null 2>&1 || true
  fi
  local vols
  vols=$(docker volume ls -q --filter "name=spike-prisma8" || true)
  if [ -n "$vols" ]; then
    docker volume rm -f $vols >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

cd /home/agent/projects/laravel-framework-benchmarking-2026

echo "=== [1/3] Running Phase C Cold Start Trials (15x source + 15x compiled) ==="
deno run -A extended/spikes/prisma8/bench/run-phasec-bench.ts coldstart 15

echo "=== [2/3] Running Phase C Ceiling (3m source + 3m compiled) ==="
deno run -A extended/spikes/prisma8/bench/run-phasec-bench.ts ceiling

echo "=== [3/3] Running Phase C Steady (5m source) ==="
deno run -A extended/spikes/prisma8/bench/run-phasec-bench.ts steady
