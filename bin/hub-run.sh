#!/usr/bin/env bash
# Run the vocorum hub in the foreground with the same scrubbed environment the
# hub has always run with (no shell API keys). This is what the systemd --user
# hub unit runs; it is loopback-only because that is how the hub is configured.
set -u

# systemd --user starts with a minimal PATH: find node where this machine keeps
# it (nvm, Pi's node, the system path) instead of trusting `command -v`.
find_node() {
  local n
  if n=$(command -v node 2>/dev/null) && [ -n "$n" ]; then printf '%s' "$n"; return 0; fi
  for n in "$HOME"/.nvm/versions/node/*/bin/node "$HOME/.local/share/pi-node/node" /usr/local/bin/node /usr/bin/node; do
    if [ -x "$n" ]; then printf '%s' "$n"; return 0; fi
  done
  return 1
}
NODE_BIN=$(find_node) || { echo "node not found (need 22.16+)" >&2; exit 1; }
NODE_DIR=$(dirname "$NODE_BIN")
HUB="${VOCORUM_HUB_BIN:-$HOME/apps/vocorum/bin/vocorum.js}"
STATE="${VOCORUM_DIR:-$HOME/.vocorum}"

[ -f "$HUB" ] || { echo "vocorum is not installed at $HUB" >&2; exit 1; }
mkdir -p "$STATE"

exec env -i HOME="$HOME" USER="$USER" LANG=C.UTF-8 \
  PATH="/usr/bin:/bin:$NODE_DIR" CHECKPOINT_DISABLE=1 \
  VOCORUM_DIR="$STATE" \
  "$NODE_BIN" "$HUB" start
