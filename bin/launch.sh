#!/usr/bin/env bash
# One-step launcher, modelled on crew chat's `chat`: make sure the vocorum hub
# and the bridge are up (systemd --user units when installed; same scrubbed
# starts otherwise), then open vocorum in a Chrome app window through WSLg with
# its own profile folder.
#
# Loopback only: no port forwarding, no tokens or one-time links written to
# disk or logs, no change to vocorum's sign-in setting, and nothing added to
# Windows startup. Set VOCORUM_BRIDGE_NO_OPEN=1 (or pass --no-open) to only
# make sure both are running.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HUB_URL="${VOCORUM_BRIDGE_HUB_URL:-http://localhost:47100}"
VOCORUM_BRIDGE_NO_OPEN="${VOCORUM_BRIDGE_NO_OPEN:-0}"

for arg in "$@"; do
  case "$arg" in
    --no-open) VOCORUM_BRIDGE_NO_OPEN=1 ;;
    --help|-h)
      echo "usage: $0 [--no-open]   start the hub and the bridge, then open the app window"
      exit 0
      ;;
  esac
done

"$ROOT/bin/ensure-up.sh" || exit 1

if [ "$VOCORUM_BRIDGE_NO_OPEN" = "1" ]; then
  echo "hub and bridge are up at $HUB_URL"
  exit 0
fi

# Open vocorum in a Chrome app window with its own profile, so the window is
# its own taskbar entry through WSLg and never mixes with browsing.
CHROME="${VOCORUM_BRIDGE_CHROME:-}"
PROFILE="${VOCORUM_BRIDGE_CHROME_PROFILE:-$HOME/.cache/vocorum-bridge/chrome-app}"
if [ -z "$CHROME" ]; then
  for c in google-chrome google-chrome-stable chromium chromium-browser; do
    if command -v "$c" >/dev/null 2>&1; then CHROME="$c"; break; fi
  done
fi
if [ -z "$CHROME" ]; then
  echo "no Chrome/Chromium on PATH; open $HUB_URL in a browser" >&2
  exit 1
fi
mkdir -p "$PROFILE"
chmod 700 "$PROFILE" 2>/dev/null || true
nohup "$CHROME" --app="$HUB_URL" --user-data-dir="$PROFILE" --no-first-run --no-default-browser-check \
  >/dev/null 2>&1 &
echo "opened $HUB_URL in $CHROME (profile $PROFILE)"
