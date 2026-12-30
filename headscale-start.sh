#!/bin/sh
set -eu

# Headscale exits when a service it needs at startup cannot be reached. Supervisor
# would lengthen its pauses without limit, then give up. Pause here instead: one
# more second after each early stop, up to 30, for as long as it takes.
STATE_FILE="/run/headscale/start-state"
EARLY_STOP=30
MAX_PAUSE=30

uptime_seconds() {
  read -r uptime _ < /proc/uptime
  echo "${uptime%%.*}"
}

started=""
early_stops=0
if [ -f "${STATE_FILE}" ]; then
  read -r started early_stops < "${STATE_FILE}" || true
fi

if [ -n "${started}" ] && [ "$(($(uptime_seconds) - started))" -lt "${EARLY_STOP}" ]; then
  early_stops=$((early_stops + 1))
  pause="${early_stops}"
  if [ "${pause}" -gt "${MAX_PAUSE}" ]; then
    pause="${MAX_PAUSE}"
  fi
  echo "Headscale stopped soon after starting; next try in ${pause} s" >&2
  sleep "${pause}"
else
  early_stops=0
fi

# Headscale is stopped here, so this is the only place where the package may write to its database.
if [ -e /app/data/ip-versions/pending.json ] || [ -e /app/data/ip-versions/saved.json ]; then
  python3 /app/code/ip_versions.py || echo "The IPv6 addresses of the devices could not be checked" >&2
fi

# Without this record the next start would not pause, so pause now instead.
if ! { printf '%s %s\n' "$(uptime_seconds)" "${early_stops}" > "${STATE_FILE}"; } 2>/dev/null; then
  echo "The start time could not be recorded; Headscale starts in 10 s" >&2
  sleep 10
fi

# Keep these exact arguments: the policy editor identifies the server by them.
exec /usr/local/bin/headscale serve --config /app/data/config.yaml
