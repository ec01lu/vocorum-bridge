#!/usr/bin/env bash
# Pair the Vocorum Windows app with this hub. Prints one single-use link (30
# minutes, default) to open on the Windows side: the app trusts the hub's
# certificate itself, so there is no profile, DNS or passkey step.
#
# Nothing is written to disk or logs: the link and code stay on your screen.
# Run it when you are ready to pair, not before.
set -u

NAME="${1:-vocorum-app}"
exec vocorum pair "$NAME" --here --app
