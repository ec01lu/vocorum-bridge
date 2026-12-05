#!/usr/bin/env bash
# Stop the vocorum bridge. When the systemd --user unit is installed AND
# active, ask systemd. Otherwise stop the process in the pid file, and only if
# that process really is this bridge: a stale pid file must never signal an
# unrelated program.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PID_FILE="$ROOT/.vocorum-bridge.pid"
UNIT="$HOME/.config/systemd/user/vocorum-bridge.service"

have_bus() { systemctl --user show-environment >/dev/null 2>&1; }

if [ -f "$UNIT" ] && have_bus && systemctl --user is-active --quiet vocorum-bridge.service; then
  systemctl --user stop vocorum-bridge.service || exit 1
  echo "vocorum-bridge stopped (systemd --user)"
  exit 0
fi

if [ ! -f "$PID_FILE" ]; then
  echo "vocorum-bridge not running (no pid file)" >&2
  exit 0
fi

PID="$(cat "$PID_FILE")"
if ! kill -0 "$PID" 2>/dev/null; then
  echo "vocorum-bridge not running (stale pid $PID); removing the pid file" >&2
  rm -f "$PID_FILE"
  exit 0
fi

# The pid must be this bridge: its command line names our CLI and this root.
if [ -r "/proc/$PID/cmdline" ]; then
  CMD="$(tr '\0' ' ' < "/proc/$PID/cmdline" 2>/dev/null)"
  case "$CMD" in
    *"$ROOT/src/cli.js"*) ;;
    *)
      echo "refusing to signal pid $PID: it is not this bridge ($CMD)" >&2
      exit 1
      ;;
  esac
fi

kill -TERM "$PID" 2>/dev/null
for _ in $(seq 1 50); do
  kill -0 "$PID" 2>/dev/null || break
  sleep 0.1
done
if kill -0 "$PID" 2>/dev/null; then
  kill -KILL "$PID" 2>/dev/null
fi
rm -f "$PID_FILE"
echo "vocorum-bridge stopped"
