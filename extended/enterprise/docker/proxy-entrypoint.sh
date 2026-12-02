#!/bin/sh
set -eu
: "${CHIRPS_1_UPSTREAM:=chirps-1:8000}"
: "${CHIRPS_2_UPSTREAM:=chirps-2:8000}"
: "${FEED_BFF_UPSTREAM:=feed-bff:8000}"
export CHIRPS_1_UPSTREAM CHIRPS_2_UPSTREAM FEED_BFF_UPSTREAM
envsubst '${CHIRPS_1_UPSTREAM} ${CHIRPS_2_UPSTREAM} ${FEED_BFF_UPSTREAM}' \
  < /etc/nginx/nginx-enterprise.conf.template \
  > /etc/nginx/nginx.conf
exec nginx -g 'daemon off;'
