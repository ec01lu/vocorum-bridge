#!/usr/bin/env bash
# Make sure the vocorum hub and the bridge are up, idempotently: systemd --user
# units when they are installed, the same scrubbed foreground runners when they
# are not. Loopback only; nothing secret is printed.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HUB_URL="${VOCORUM_BRIDGE_HUB_URL:-http://localhost:47100}"
HUB_UNIT="$HOME/.config/systemd/user/vocorum-hub.service"
BRIDGE_UNIT="$HOME/.config/systemd/user/vocorum-bridge.service"

# Any HTTP answer means the hub is up: a hub that only opens on paired devices
# answers 403 to this unpaired check.
hub_up() {
  local code
  code=$(curl -sS -o /dev/null -m 3 -w '%{http_code}' "$HUB_URL/" 2>/dev/null)
  [ "${code:-000}" != "000" ]
}

bridge_up() {
  if [ -f "$BRIDGE_UNIT" ] && systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user is-active --quiet vocorum-bridge.service 2>/dev/null && return 0
  fi
  [ -f "$ROOT/.vocorum-bridge.pid" ] && kill -0 "$(cat "$ROOT/.vocorum-bridge.pid")" 2>/dev/null
}

# systemd --user is the preferred path; the bridge's own pid file is the fallback.
systemd_path() {
  [ -f "$HUB_UNIT" ] && [ -f "$BRIDGE_UNIT" ] && systemctl --user show-environment >/dev/null 2>&1
}

if systemd_path; then
  systemctl --user start vocorum-hub.service || exit 1
else
  if ! hub_up; then
    echo "starting the vocorum hub…"
    mkdir -p "$HOME/.vocorum"
    setsid "$ROOT/bin/hub-run.sh" </dev/null >>"$HOME/.vocorum/vocorum.log" 2>&1 &
  fi
fi
for _ in $(seq 1 60); do
  hub_up && break
  sleep 0.5
done
hub_up || { echo "the hub did not come up; see $HOME/.vocorum/vocorum.log and journalctl --user -u vocorum-hub" >&2; exit 1; }
echo "hub up at $HUB_URL"

if systemd_path; then
  systemctl --user start vocorum-bridge.service || exit 1
else
  "$ROOT/bin/start.sh" || exit 1
fi
for _ in $(seq 1 60); do
  bridge_up && break
  sleep 0.5
done
bridge_up || { echo "the bridge did not come up; see ~/.vocorum/vocorum-bridge.log and journalctl --user -u vocorum-bridge" >&2; exit 1; }
echo "bridge up"
