#!/bin/bash
# Builds the Windows installer and the portable program on Linux. Needs Wine 11 or newer for one step
# (the installer writes its own uninstaller), found through WINE_HOME or on the PATH.
#   tools/package-windows.sh          everything, as small as possible
#   tools/package-windows.sh quick    without compression, for trying things out
set -e
cd "$(dirname "$0")/.."
WINE_HOME=${WINE_HOME:-/opt/wine-stable}
[ -x "$WINE_HOME/bin/wine" ] && export PATH="$WINE_HOME/bin:$PATH"
# Making a Wine profile can take minutes, longer than the packager waits, so it is made once and kept.
CACHE=${AEROGRAM_WINE:-$HOME/.cache/aerogram-wine}
mkdir -p "$CACHE/run"; chmod 700 "$CACHE" "$CACHE/run"
unset TMPDIR
export WINEPREFIX="$CACHE/prefix" XDG_RUNTIME_DIR="$CACHE/run" WINEDEBUG=-all WINEDLLOVERRIDES="mscoree,mshtml="
if [ ! -f "$CACHE/ready" ]; then
  echo "Preparing Wine once, this can take some minutes"
  timeout 600 xvfb-run -a wineboot --init >/dev/null 2>&1
  touch "$CACHE/ready"
fi
trap 'wineserver -k 2>/dev/null || true' EXIT
node tools/build.mjs desktop
MORE=()
[ "$1" = quick ] && { shift; MORE=(-c.compression=store); }
xvfb-run -a npx electron-builder --win --x64 --publish never --config desktop/builder.json "${MORE[@]}" "$@"
