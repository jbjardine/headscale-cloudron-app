#!/bin/sh
set -eu
mkdir -p /app/data
chown -R cloudron /app/data
if [ -f /app/data/admin-relay-secret ]; then chmod 600 /app/data/admin-relay-secret; fi
exec su-exec cloudron python3 /app/code/relay.py admin
