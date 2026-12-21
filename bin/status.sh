#!/usr/bin/env bash
# Print what is running: the hub on loopback, the bridge, its unit states and
# the last lines of each log. Reads only; never prints a token.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HUB_URL="${VOCORUM_BRIDGE_HUB_URL:-http://localhost:47100}"

# Any HTTP answer (a paired-only hub answers 403 here) means the hub is up.
code=$(curl -sS -o /dev/null -m 3 -w '%{http_code}' "$HUB_URL/" 2>/dev/null)
if [ "${code:-000}" != "000" ]; then
  echo "hub      up   $HUB_URL"
else
  echo "hub      down $HUB_URL"
fi

have_bus=0
if systemctl --user show-environment >/dev/null 2>&1; then have_bus=1; fi
if [ "$have_bus" = "1" ]; then
  for unit in vocorum-hub vocorum-bridge; do
    state=$(systemctl --user is-active "$unit.service" 2>/dev/null || true)
    echo "$unit ${state:-unknown}"
  done
fi

PID_FILE="$ROOT/.vocorum-bridge.pid"
if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "bridge   up   (pid $(cat "$PID_FILE"))"
elif [ "$have_bus" = "1" ] && systemctl --user is-active --quiet vocorum-bridge.service 2>/dev/null; then
  echo "bridge   up   (systemd --user)"
else
  echo "bridge   down"
fi

echo
echo "hub log:    ${VOCORUM_DIR:-$HOME/.vocorum}/vocorum.log, journalctl --user -u vocorum-hub"
echo "bridge log: ${VOCORUM_BRIDGE_LOG:-$HOME/.vocorum/vocorum-bridge.log}, journalctl --user -u vocorum-bridge"
