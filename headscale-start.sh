#!/bin/sh
# Supervisor runs this for every Headscale start. Headscale is stopped here, so
# this is the only place where the package may write to its database.
if [ -e /app/data/ip-versions/pending.json ] || [ -e /app/data/ip-versions/saved.json ]; then
  python3 /app/code/ip_versions.py || echo "The IPv6 addresses of the devices could not be checked" >&2
fi
exec /usr/local/bin/headscale serve --config /app/data/config.yaml
