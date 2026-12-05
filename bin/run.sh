#!/usr/bin/env bash
# Run the bridge in the foreground with a scrubbed environment: what the
# systemd --user unit runs, and what start.sh detaches. No shell API key or
# secret ever reaches the process, and the bot key is read from its 0600 file
# at runtime, never printed.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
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
CONFIG="${VOCORUM_BRIDGE_CONFIG:-$ROOT/config/config.json}"

if [ ! -d "$ROOT/node_modules/ws" ]; then
  echo "vocorum-bridge is not installed; run $ROOT/bin/install.sh first" >&2
  exit 1
fi
if [ ! -f "$CONFIG" ]; then
  echo "no config at $CONFIG; copy config/config.example.json and edit it" >&2
  exit 1
fi

exec env -i HOME="$HOME" USER="$USER" LANG=C.UTF-8 \
  PATH="/usr/bin:/bin:$NODE_DIR:$HOME/.local/bin:$HOME/.cargo/bin" \
  VOCORUM_BRIDGE_CONFIG="$CONFIG" \
  "$NODE_BIN" "$ROOT/src/cli.js" start
