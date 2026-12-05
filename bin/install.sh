#!/usr/bin/env bash
# Install the vocorum bridge: its one npm dependency, a config, the systemd
# --user units for the hub and the bridge, and the WSL desktop entry (which only
# runs bin/launch.sh). Nothing is added to Windows startup, and vocorum's
# sign-in and update settings are never changed.
set -eu

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
UNIT_DIR="$HOME/.config/systemd/user"
ENABLE=1
for arg in "$@"; do
  case "$arg" in
    --no-systemd) ENABLE=0 ;;
    --help|-h)
      echo "usage: $0 [--no-systemd]   install dependency, config and launcher"
      exit 0
      ;;
  esac
done

command -v node >/dev/null 2>&1 || { echo "node is required (>= 22.16)" >&2; exit 1; }
node -e 'const [a,b]=process.versions.node.split(".").map(Number); if(a<22||(a===22&&b<16)){console.error("node >= 22.16 required"); process.exit(1)}'

if [ ! -d "$ROOT/node_modules/ws" ]; then
  ( cd "$ROOT" && npm install --omit=dev )
fi

if [ ! -f "$ROOT/config/config.json" ]; then
  cp "$ROOT/config/config.example.json" "$ROOT/config/config.json"
  echo "created $ROOT/config/config.json (edit it for your homes)"
fi

chmod +x "$ROOT"/bin/*.sh "$ROOT"/src/cli.js "$ROOT"/test/lab/run-lab.sh

# systemd --user units, so a WSL session start brings the hub and the bridge up
# and a crash is restarted. The units run the same scrubbed foreground scripts
# as the manual path; nothing secret is in them.
if [ "$ENABLE" = "1" ]; then
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_DIR/vocorum-hub.service" <<EOF
[Unit]
Description=vocorum hub (127.0.0.1, loopback only)
After=network.target

[Service]
Type=simple
ExecStart=$ROOT/bin/hub-run.sh
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
  cat > "$UNIT_DIR/vocorum-bridge.service" <<EOF
[Unit]
Description=vocorum bridge (Pi + firstmate engine for the hub)
After=vocorum-hub.service

[Service]
Type=simple
ExecStart=$ROOT/bin/run.sh
Environment=VOCORUM_BRIDGE_CONFIG=$ROOT/config/config.json
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
EOF
  chmod 644 "$UNIT_DIR/vocorum-hub.service" "$UNIT_DIR/vocorum-bridge.service"
  if systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user daemon-reload
    systemctl --user enable vocorum-hub.service vocorum-bridge.service >/dev/null 2>&1 || true
    echo "wrote and enabled $UNIT_DIR/vocorum-{hub,bridge}.service"
  else
    echo "wrote $UNIT_DIR/vocorum-{hub,bridge}.service (no user systemd bus now; enable later with systemctl --user enable vocorum-hub vocorum-bridge)"
  fi
else
  echo "skipped the systemd --user units (--no-systemd)"
fi

# A WSLg desktop entry, so the launcher is one click in the WSL desktop and
# carries its own icon and taskbar entry. Windows cannot start Linux programs
# here (interop is off), so nothing is added to Windows startup.
APPS="$HOME/.local/share/applications"
mkdir -p "$APPS"
cat > "$APPS/vocorum-bridge.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Vocorum Bridge
Comment=Open the vocorum hub with the Pi + firstmate engine
Exec=$ROOT/bin/launch.sh
Icon=$ROOT/assets/vocorum-bridge.svg
Terminal=false
Categories=Development;
StartupNotify=true
StartupWMClass=vocorum-bridge
Actions=no-window;

[Desktop Action no-window]
Name=Start hub and bridge only
Exec=$ROOT/bin/windows-start.sh --no-open
EOF
chmod 644 "$APPS/vocorum-bridge.desktop"
echo "wrote $APPS/vocorum-bridge.desktop"

echo
echo "Installed."
echo "  Open it:            $ROOT/bin/launch.sh   (or the Vocorum Bridge desktop icon)"
echo "  From Windows:       wsl.exe -d <distro> -- bash -lc '$ROOT/bin/windows-start.sh'  (see the README)"
echo "  Start/stop only:    $ROOT/bin/start.sh / $ROOT/bin/stop.sh"
echo "  Units:              systemctl --user status vocorum-hub vocorum-bridge"
echo "  Mint the bot key:   vocorum bots add vocorum-bridge --guild Home --out ~/.vocorum/vocorum-bridge.env"
