#!/usr/bin/env bash
# Start the vocorum bridge. With the systemd --user unit installed (install.sh
# writes it) this is `systemctl --user start`, idempotent; without it the
# bridge is detached with the same scrubbed environment as bin/run.sh.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PID_FILE="$ROOT/.vocorum-bridge.pid"
LOG="${VOCORUM_BRIDGE_LOG:-$HOME/.vocorum/vocorum-bridge.log}"
UNIT="$HOME/.config/systemd/user/vocorum-bridge.service"

if [ -f "$UNIT" ] && systemctl --user show-environment >/dev/null 2>&1; then
  systemctl --user start vocorum-bridge.service || exit 1
  echo "vocorum-bridge started (systemd --user)"
  exit 0
fi

if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "vocorum-bridge already running (pid $(cat "$PID_FILE"))" >&2
  exit 0
fi

mkdir -p "$(dirname "$LOG")"
setsid "$ROOT/bin/run.sh" </dev/null >>"$LOG" 2>&1 &
echo $! > "$PID_FILE"
echo "vocorum-bridge started (pid $(cat "$PID_FILE"), log $LOG)"
