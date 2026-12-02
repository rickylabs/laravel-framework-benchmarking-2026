#!/bin/sh
set -eu

: "${UPSTREAM_HOST:?UPSTREAM_HOST is required}"
: "${UPSTREAM_PORT:?UPSTREAM_PORT is required}"
: "${PROXY_FORWARDED_PROTO:=http}"
export UPSTREAM_HOST UPSTREAM_PORT PROXY_FORWARDED_PROTO

envsubst '${UPSTREAM_HOST} ${UPSTREAM_PORT} ${PROXY_FORWARDED_PROTO}' \
  < /etc/nginx/nginx.conf.template \
  > /etc/nginx/nginx.conf

exec nginx -g 'daemon off;'
