#!/usr/bin/env bash
set -euo pipefail
exec flock -w 3600 /tmp/spike-bench.lock "$@"
