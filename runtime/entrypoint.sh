#!/bin/sh
set -eu
umask 077
mkdir -p "$XDG_RUNTIME_DIR"
touch "$XAUTHORITY"
exec xvfb-run -n 101 -f "$XAUTHORITY" -e /dev/stderr \
    -s '-screen 0 1280x800x24 -nolisten tcp -noreset' dbus-run-session -- "$@"
