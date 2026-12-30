#!/bin/sh
set -eu

# Do not wait for the console key: the API proxy reads it for each request and
# answers 503 until it exists. Devices and /health must not depend on it.
exec /usr/sbin/caddy run --config /app/code/Caddyfile --adapter caddyfile
