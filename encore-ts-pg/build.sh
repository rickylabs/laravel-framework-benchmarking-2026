#!/bin/sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
IMAGE_TAG="${1:-chirper-encore-ts-pg:latest}"

export DOCKER_HOST="${DOCKER_HOST:-tcp://framework-bench-dind:2375}"
exec docker build -t "${IMAGE_TAG}" -f "${SCRIPT_DIR}/Dockerfile" "${SCRIPT_DIR}"
