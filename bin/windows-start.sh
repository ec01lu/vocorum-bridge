#!/usr/bin/env bash
# What a Windows taskbar shortcut calls: Windows runs wsl.exe, which starts the
# WSL session, and this script makes sure the user's systemd bus is up, starts
# the vocorum hub and the bridge if they are not running, waits for both, and
# opens the vocorum window.
#
# Windows-to-WSL works even with Linux-to-Windows interop off: the shortcut runs
#   wsl.exe -d <distro> -- bash -lc "$HOME/dev/.../bin/windows-start.sh"
# (exact steps in the README). Loopback only; no token or sign-in link is
# written to disk or printed.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NO_OPEN="${VOCORUM_BRIDGE_NO_OPEN:-0}"
for arg in "$@"; do
  case "$arg" in
    --no-open) NO_OPEN=1 ;;
    --help|-h)
      echo "usage: $0 [--no-open]   cold-start WSL services, then open the vocorum window"
      exit 0
      ;;
  esac
done

# A brand-new WSL session may still be bringing up the user manager. Wait for
# it (bounded), then hand over to the normal launcher.
for _ in $(seq 1 60); do
  if systemctl --user show-environment >/dev/null 2>&1; then break; fi
  sleep 0.5
done

if [ "$NO_OPEN" = "1" ]; then
  VOCORUM_BRIDGE_NO_OPEN=1 exec "$ROOT/bin/launch.sh" --no-open
fi
exec "$ROOT/bin/launch.sh"
