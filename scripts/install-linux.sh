#!/usr/bin/env bash
# Install LCDiff on Linux (Ubuntu 22.04+ / other glibc 2.35+ distros).
#
# Two modes, auto-detected from the artifact you point it at:
#   * .AppImage -> installs a portable launcher to ~/.local/bin/lcdiff and a
#                  desktop entry, so `lcdiff` works on PATH and it shows in the
#                  app menu. No root needed.
#   * .deb      -> installs system-wide via apt (needs sudo).
#
# Usage:
#   scripts/install-linux.sh                       # auto-find AppImage/deb next to script or CWD
#   scripts/install-linux.sh path/to/LCDiff_0.2.0_amd64.AppImage
#   scripts/install-linux.sh path/to/LCDiff_0.2.0_amd64.deb
#   LCDIFF_PREFIX=/usr/local scripts/install-linux.sh app.AppImage   # system-wide AppImage (sudo)
set -euo pipefail

if [[ "$(uname -s)" != "Linux" ]]; then
  printf 'This installer is for Linux. On macOS use scripts/install-macos.sh.\n' >&2
  exit 1
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Never kill it: LCDiff may hold unsaved changes. Compare the executable, because
# an AppImage process does not carry the app's name.
require_closed_lcdiff() {
  local exe
  for exe in /proc/[0-9]*/exe; do
    case "$(readlink "$exe" 2>/dev/null || true)" in
      */lcdiff-desktop | */lcdiff-desktop\ \(deleted\))
        printf 'LCDiff is running. Save your work, quit LCDiff, then run this installer again.\n' >&2
        exit 1
        ;;
    esac
  done
}

# --- locate the artifact -----------------------------------------------------
ART="${1:-}"
if [[ -z "$ART" ]]; then
  FOUND="$(ls -1 "$HERE"/LCDiff_*.AppImage "$PWD"/LCDiff_*.AppImage \
    "$HERE"/LCDiff_*.deb "$PWD"/LCDiff_*.deb 2>/dev/null | sort -u || true)"
  if [[ "$FOUND" == *$'\n'* ]]; then
    printf 'Several LCDiff packages found. Pass the one to install:\n%s\n' "$FOUND" >&2
    exit 1
  fi
  ART="$FOUND"
fi
if [[ -z "$ART" || ! -f "$ART" ]]; then
  printf 'No LCDiff .AppImage or .deb found. Pass the path: scripts/install-linux.sh path/to/LCDiff*.AppImage\n' >&2
  exit 1
fi
# apt takes a bare file name for a package name.
ART="$(realpath "$ART")"
require_closed_lcdiff

case "$ART" in
  *.deb)
    printf '==> Installing %s via apt (needs sudo)\n' "$ART"
    sudo apt-get update
    sudo apt-get install -y "$ART"
    printf '\nDone. Launch from the app menu or run: lcdiff\n'
    ;;
  *.AppImage)
    PREFIX="${LCDIFF_PREFIX:-$HOME/.local}"
    BIN="$PREFIX/bin"
    APPS_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
    OPT="$PREFIX/lib/lcdiff"
    SUDO=""
    [[ -w "$PREFIX" || "$PREFIX" == "$HOME/.local" ]] || SUDO="sudo"
    [[ "$PREFIX" != "$HOME/.local" ]] && APPS_DIR="/usr/share/applications"

    printf '==> Installing AppImage to %s/LCDiff.AppImage\n' "$OPT"
    $SUDO mkdir -p "$OPT" "$BIN" "$APPS_DIR"
    # Rename into place: an interrupted copy must not replace a working app.
    $SUDO cp "$ART" "$OPT/LCDiff.AppImage.new"
    $SUDO chmod +x "$OPT/LCDiff.AppImage.new"
    $SUDO mv -f "$OPT/LCDiff.AppImage.new" "$OPT/LCDiff.AppImage"

    # An AppImage starts the app in another folder, so the launcher makes paths
    # absolute first. Rename into place: writing would follow an older symlink.
    $SUDO tee "$BIN/lcdiff.new" >/dev/null <<EOF
#!/bin/sh
previous=start
for arg do
  case "\$previous:\$arg" in
    start:diff | --focus:* | *:-* | *:/*) ;;
    *) [ ! -e "\$arg" ] || arg="\$PWD/\$arg" ;;
  esac
  previous="\$arg"
  shift
  set -- "\$@" "\$arg"
done
exec "$OPT/LCDiff.AppImage" "\$@"
EOF
    $SUDO chmod 755 "$BIN/lcdiff.new"
    $SUDO mv -f "$BIN/lcdiff.new" "$BIN/lcdiff"

    printf '==> Writing desktop entry\n'
    DESKTOP="$APPS_DIR/lcdiff.desktop"
    $SUDO tee "$DESKTOP" >/dev/null <<EOF
[Desktop Entry]
Type=Application
Name=LCDiff
Comment=Inspect, compare, and merge JAR/ZIP archives and folders
Exec=$OPT/LCDiff.AppImage %F
Terminal=false
Categories=Development;Utility;
MimeType=application/java-archive;application/zip;
EOF

    if ! printf '%s' ":$PATH:" | grep -q ":$BIN:"; then
      printf '\nNote: %s is not on your PATH. Add this to your shell rc:\n  export PATH="%s:$PATH"\n' "$BIN" "$BIN"
    fi
    printf '\nDone. Launch from the app menu or run: lcdiff\n'
    printf 'On Wayland, if drag-and-drop misbehaves: GDK_BACKEND=x11 lcdiff\n'
    ;;
  *)
    printf 'Unsupported artifact: %s (expected .AppImage or .deb)\n' "$ART" >&2
    exit 1
    ;;
esac
