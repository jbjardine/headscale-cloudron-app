#!/bin/sh
set -eu

# This script stays the main process, so it handles stop signals from the start.
child=""
stopping=""
trap 'stopping=1; [ -z "${child}" ] || kill -TERM "${child}" 2>/dev/null || true' TERM INT

APP_ORIGIN="${CLOUDRON_APP_ORIGIN:-http://localhost:8080}"
CONFIG_PATH="${HEADSCALE_CONFIG:-/app/data/config.yaml}"
DB_PATH="/app/data/db.sqlite"
ACL_PATH="/app/data/acl.hujson"
NOISE_KEY_PATH="/app/data/noise_private.key"
DERP_KEY_PATH="/app/data/derp_server_private.key"
UNIX_SOCKET="/run/headscale/headscale.sock"
HEADSCALE_LISTEN_ADDR="127.0.0.1:8081"
HEADSCALE_GRPC_ADDR="127.0.0.1:50443"
CADDY_DATA_DIR="/run/caddy/data"
CADDY_CONFIG_DIR="/run/caddy/config"
UI_RUNTIME_DIR="/run/headscale-ui"

write_default_acl() {
  cat > "${ACL_PATH}" <<'EOF'
{}
EOF
}

is_generated_empty_acl() {
  python3 - "${ACL_PATH}" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        data = json.load(handle)
except Exception:
    sys.exit(1)

empty_acl_default = {"acls": []}

sys.exit(0 if data == empty_acl_default else 1)
PY
}

is_generated_allow_all_acl() {
  python3 - "${ACL_PATH}" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        data = json.load(handle)
except Exception:
    sys.exit(1)

old_default = {
    "acls": [
        {
            "action": "accept",
            "src": ["*"],
            "dst": ["*:*"],
        }
    ]
}

sys.exit(0 if data == old_default else 1)
PY
}

migrate_trusted_proxies() {
  python3 - "${CONFIG_PATH}" <<'PY'
import re
import sys

path = sys.argv[1]
with open(path, "r", encoding="utf-8") as handle:
    lines = handle.readlines()

trusted_proxies_default = [
    "trusted_proxies:\n",
    "  - 127.0.0.1/32\n",
    "  - ::1/128\n",
]

trust_key_re = re.compile(r"^trusted_proxies:\s*")
trust_empty_re = re.compile(r"^trusted_proxies:\s*\[\s*\]\s*(?:#.*)?$")

has_top_level_trusted_proxies = False
has_empty_trusted_proxies = False
for line in lines:
    if trust_key_re.match(line):
        has_top_level_trusted_proxies = True
        if trust_empty_re.match(line):
            has_empty_trusted_proxies = True
        break

updated_lines = lines

if has_empty_trusted_proxies:
    updated_lines = []
    for line in lines:
        if trust_empty_re.match(line):
            updated_lines.extend(trusted_proxies_default)
        else:
            updated_lines.append(line)
elif not has_top_level_trusted_proxies:
    insert_after = None
    anchor_order = [
        "grpc_allow_insecure:",
        "grpc_listen_addr:",
        "listen_addr:",
        "server_url:",
    ]
    for index, line in enumerate(lines):
        if line.startswith("grpc_allow_insecure:"):
            insert_after = index
            break
    if insert_after is not None:
        updated_lines = lines[:insert_after + 1] + trusted_proxies_default + lines[insert_after + 1:]
    else:
        for anchor in anchor_order[1:]:
            for index, line in enumerate(lines):
                if line.startswith(anchor):
                    insert_after = index
                    break
            if insert_after is not None:
                break
        if insert_after is not None:
            updated_lines = lines[:insert_after + 1] + trusted_proxies_default + lines[insert_after + 1:]
        else:
            updated_lines = trusted_proxies_default + lines

if updated_lines != lines:
    with open(path, "w", encoding="utf-8") as handle:
        handle.writelines(updated_lines)
PY
}

mkdir -p /app/data /run/headscale "${CADDY_DATA_DIR}" "${CADDY_CONFIG_DIR}" "${UI_RUNTIME_DIR}"

if [ ! -f "${ACL_PATH}" ]; then
  write_default_acl
elif [ ! -f "${ACL_PATH}.managed" ] && is_generated_empty_acl; then
  cp "${ACL_PATH}" "${ACL_PATH}.deny-all-default-$(date -u +%Y%m%d%H%M%S)"
  write_default_acl
elif [ ! -f "${ACL_PATH}.managed" ] && is_generated_allow_all_acl; then
  cp "${ACL_PATH}" "${ACL_PATH}.allow-all-default-$(date -u +%Y%m%d%H%M%S)"
  write_default_acl
fi

# A full app restart starts a new Headscale process from the current file.
# Clear only here; a proxy-only restart must report an interrupted operation.
rm -f "${ACL_PATH}.pending"
# Likewise, begin with the shortest pause between Headscale start attempts.
rm -f /run/headscale/start-state

if [ ! -f "${DB_PATH}" ]; then
  touch "${DB_PATH}"
fi

if [ ! -f "${CONFIG_PATH}" ] && [ "${CONFIG_PATH}" = "/app/data/config.yaml" ]; then
  cat > "${CONFIG_PATH}" <<EOF
server_url: ${APP_ORIGIN}
listen_addr: ${HEADSCALE_LISTEN_ADDR}
metrics_listen_addr: 127.0.0.1:9090
grpc_listen_addr: ${HEADSCALE_GRPC_ADDR}
grpc_allow_insecure: false
trusted_proxies:
  - 127.0.0.1/32
  - ::1/128

noise:
  private_key_path: ${NOISE_KEY_PATH}

prefixes:
  v4: 100.64.0.0/10
  v6: fd7a:115c:a1e0::/48
  allocation: sequential

derp:
  server:
    enabled: false
    region_id: 999
    region_code: "headscale"
    region_name: "Headscale Embedded DERP"
    verify_clients: true
    stun_listen_addr: "0.0.0.0:3478"
    private_key_path: ${DERP_KEY_PATH}
    automatically_add_embedded_derp_region: true
  urls:
    - https://controlplane.tailscale.com/derpmap/default
  paths: []
  auto_update_enabled: true
  update_frequency: "3h"

disable_check_updates: false
node:
  expiry: 0
  ephemeral:
    inactivity_timeout: "30m"

database:
  type: sqlite
  debug: false
  gorm:
    prepare_stmt: true
    parameterized_queries: true
    skip_err_record_not_found: true
    slow_threshold: 1000
  sqlite:
    path: ${DB_PATH}
    write_ahead_log: true
    wal_autocheckpoint: 1000

log:
  level: info
  format: text

policy:
  mode: file
  path: ${ACL_PATH}

dns:
  magic_dns: false
  base_domain: ""
  override_local_dns: false
  nameservers:
    global: []
  search_domains: []
  extra_records: []

unix_socket: ${UNIX_SOCKET}
unix_socket_permission: "0770"

logtail:
  enabled: false
EOF
fi

if [ -f "${CONFIG_PATH}" ]; then
  # It may hold an OIDC client secret.
  chmod 600 "${CONFIG_PATH}" || true
  [ ! -f "${CONFIG_PATH}.before-cloudron-derp" ] || chmod 600 "${CONFIG_PATH}.before-cloudron-derp" || true
  migrate_trusted_proxies
  python3 /app/code/derp_config.py "${CONFIG_PATH}"

  if grep -q '^randomize_client_port:' "${CONFIG_PATH}"; then
    sed -i '/^randomize_client_port:.*/d' "${CONFIG_PATH}"
  fi

  if grep -qE '^listen_addr:\s*.*:8080\s*$' "${CONFIG_PATH}"; then
    sed -i "s#^listen_addr:.*#listen_addr: ${HEADSCALE_LISTEN_ADDR}#g" "${CONFIG_PATH}"
  fi
  if grep -qE '^grpc_listen_addr:\s*.*:50443\s*$' "${CONFIG_PATH}"; then
    sed -i "s#^grpc_listen_addr:.*#grpc_listen_addr: ${HEADSCALE_GRPC_ADDR}#g" "${CONFIG_PATH}"
  fi
fi

RUN_USER="root"
if id -u cloudron >/dev/null 2>&1; then
  RUN_USER="cloudron"
elif id -u headscale >/dev/null 2>&1; then
  RUN_USER="headscale"
fi

chown -R "${RUN_USER}" /app/data /run/headscale /run/caddy "${UI_RUNTIME_DIR}" || true

SPLIT_FILE=/app/data/admin-split.json
CONSOLE_FILE=/app/data/admin-console.json
if [ -f /app/data/admin-relay-secret ]; then
  chmod 600 /app/data/admin-relay-secret
fi
# Anything at this path means the console moved to another app. Caddy looks for
# a regular file, so replace a broken entry instead of reopening the console.
keep_console_closed() {
  if { [ -e "${SPLIT_FILE}" ] || [ -L "${SPLIT_FILE}" ]; } && [ ! -f "${SPLIT_FILE}" ]; then
    mv "${SPLIT_FILE}" "${SPLIT_FILE}.invalid-$(date -u +%Y%m%d%H%M%S)"
    echo '{}' > "${SPLIT_FILE}"
    chown "${RUN_USER}" "${SPLIT_FILE}" || true
    echo "Separate console configuration is invalid; administration remains closed" >&2
  fi
}
keep_console_closed
[ ! -f "${SPLIT_FILE}" ] || chmod a+r "${SPLIT_FILE}"

# Cloudron signs users in at its reverse proxy, so only that peer may open the
# console. Direct Docker installs have no such address and, as documented, need
# their own authentication proxy.
if [ -n "${CLOUDRON_PROXY_IP:-}" ]; then
  HEADSCALE_CONSOLE_PEERS="${CLOUDRON_PROXY_IP}"
elif [ -n "${CLOUDRON:-}" ]; then
  HEADSCALE_CONSOLE_PEERS="127.0.0.1"
  echo "CLOUDRON_PROXY_IP is missing; the console stays closed" >&2
else
  HEADSCALE_CONSOLE_PEERS="0.0.0.0/0 ::/0"
fi
export HEADSCALE_CONSOLE_PEERS

export XDG_DATA_HOME="${CADDY_DATA_DIR}"
export XDG_CONFIG_HOME="${CADDY_CONFIG_DIR}"

# This app is either a Headscale server or, once paired, the console of another
# one. The console page creates or removes CONSOLE_FILE; switch when it changes.
# A main app never becomes a console, or its devices would lose it.
wanted_role() {
  if [ -f "${CONSOLE_FILE}" ] && [ -f /app/data/admin-relay-secret ] && [ ! -e "${SPLIT_FILE}" ] &&
      [ ! -e /app/data/admin-pending.json ] && grep -q '"coordinationAppId"' "${CONSOLE_FILE}"; then
    echo console
  else
    echo headscale
  fi
}

while :; do
  role="$(wanted_role)"
  if [ "${role}" = console ]; then
    HEADSCALE_CONSOLE_ROLE=1 su-exec "${RUN_USER}" python3 /app/code/admin-relay.py admin &
  else
    /usr/bin/supervisord -c /app/code/supervisord.conf &
  fi
  child=$!
  # A stop signal may have arrived before the child was known.
  [ -z "${stopping}" ] || kill -TERM "${child}" 2>/dev/null || true
  while [ -z "${stopping}" ] && kill -0 "${child}" 2>/dev/null && [ "$(wanted_role)" = "${role}" ]; do
    sleep 1 &
    wait $! || true
    keep_console_closed
  done

  switching=""
  if [ -z "${stopping}" ] && kill -0 "${child}" 2>/dev/null; then
    switching=1
    echo "Switching this app from ${role} to $(wanted_role)"
    kill -TERM "${child}" 2>/dev/null || true
  fi
  # A trapped signal interrupts wait, so wait until the child is really gone.
  status=0
  while :; do
    wait "${child}" && status=0 || status=$?
    kill -0 "${child}" 2>/dev/null || break
  done
  if [ -n "${stopping}" ] || [ -z "${switching}" ]; then
    exit "${status}"
  fi
done
