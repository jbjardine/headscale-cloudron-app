#!/bin/sh
set -eu

CONFIG_PATH="/app/data/config.yaml"
KEY_FILE="/app/data/ui_apikey"
UI_CONFIG="/run/headscale-ui/config.js"
APP_ORIGIN="${CLOUDRON_APP_ORIGIN:-http://localhost:8080}"
SOCKET_PATH="/run/headscale/headscale.sock"
HEADSCALE_API_URL="${HEADSCALE_API_URL:-http://127.0.0.1:8081}"
UI_APIKEY_EXPIRATION="${UI_APIKEY_EXPIRATION:-3650d}"

# Headscale starts only once the services it needs answer, so never give up.
wait_for_api() {
  waited=0
  until [ -S "${SOCKET_PATH}" ] && curl -fsS --max-time 5 "${HEADSCALE_API_URL}/health" >/dev/null 2>&1; do
    waited=$((waited + 1))
    if [ "${waited}" -eq 60 ]; then
      echo "Headscale is not ready yet; the console opens once it is" >&2
    fi
    sleep 1
  done
}

# Only an explicit refusal makes a key invalid. No answer means Headscale is
# restarting: keep the key and ask again.
api_key_is_valid() {
  candidate_key="$1"
  if [ -z "${candidate_key}" ]; then
    return 1
  fi

  refused=0
  while [ "${refused}" -lt 5 ]; do
    status="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
      -H "Accept: application/json" \
      -H "Authorization: Bearer ${candidate_key}" \
      "${HEADSCALE_API_URL}/api/v1/user" 2>/dev/null || true)"
    case "${status}" in
      2??) return 0 ;;
      4??) refused=$((refused + 1)) ;;
    esac
    sleep 1
  done

  return 1
}

create_api_key() {
  key_json="$(headscale --config "${CONFIG_PATH}" apikeys create --expiration "${UI_APIKEY_EXPIRATION}" --output json)" || return 1
  printf '%s' "${key_json}" | python3 -c 'import json,sys; v=json.load(sys.stdin); print(v["key"] if isinstance(v, dict) else v)'
}

cat > "${UI_CONFIG}" <<EOF
(function () {
  var url = window.location.origin + '/web';
  try {
    localStorage.setItem('headscaleURL', url);
    localStorage.removeItem('headscaleAPIKey');
  } catch (e) {
    console.warn('Headscale UI bootstrap failed', e);
  }
})();
EOF

wait_for_api

api_key="$(cat "${KEY_FILE}" 2>/dev/null || true)"
if ! api_key_is_valid "${api_key}"; then
  if [ -s "${KEY_FILE}" ]; then
    backup_path="${KEY_FILE}.invalid-$(date -u +%Y%m%d%H%M%S)"
    mv "${KEY_FILE}" "${backup_path}"
    chmod 600 "${backup_path}"
  fi

  until api_key="$(create_api_key)" && [ -n "${api_key}" ]; do
    echo "The console key could not be created; next try in 30 s" >&2
    sleep 30
  done
  if ! api_key_is_valid "${api_key}"; then
    echo "New Headscale UI API key did not validate" >&2
    exit 1
  fi

  # The console is already being served: never show it a partial key.
  (umask 077; printf '%s\n' "${api_key}" > "${KEY_FILE}.new")
  mv "${KEY_FILE}.new" "${KEY_FILE}"
fi
