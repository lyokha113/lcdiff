#!/usr/bin/env bash
# Install LCDiff on macOS from the release DMG.
#
# LCDiff is distributed unsigned / ad-hoc signed (no Apple Developer ID), so
# this script also clears the Gatekeeper quarantine flag — otherwise macOS
# refuses to open it ("LCDiff is damaged / cannot be opened").
#
# Usage:
#   scripts/install-macos.sh                 # auto-find the DMG next to this script or in CWD
#   scripts/install-macos.sh path/to/LCDiff-0.2.0-aarch64.dmg
#   LCDIFF_LINK_CLI=1 scripts/install-macos.sh   # also add an `lcdiff` launcher to /usr/local/bin
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  printf 'This installer is for macOS. On Linux use scripts/install-linux.sh.\n' >&2
  exit 1
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APPS="/Applications"
APP_NAME="LCDiff.app"

# Never kill it: LCDiff may hold unsaved changes.
require_closed_lcdiff() {
  if pgrep -x lcdiff-desktop >/dev/null; then
    printf 'LCDiff is running. Save your work, quit LCDiff, then run this installer again.\n' >&2
    exit 1
  fi
}

# --- locate the DMG ----------------------------------------------------------
DMG="${1:-}"
if [[ -z "$DMG" ]]; then
  FOUND="$(ls -1 "$HERE"/LCDiff-*.dmg "$PWD"/LCDiff-*.dmg 2>/dev/null | sort -u || true)"
  if [[ "$FOUND" == *$'\n'* ]]; then
    printf 'Several DMGs found. Pass the one to install:\n%s\n' "$FOUND" >&2
    exit 1
  fi
  DMG="$FOUND"
fi
if [[ -z "$DMG" || ! -f "$DMG" ]]; then
  printf 'No DMG found. Pass the path: scripts/install-macos.sh path/to/LCDiff-*.dmg\n' >&2
  exit 1
fi
printf '==> Installing from %s\n' "$DMG"
require_closed_lcdiff

# --- mount, copy, unmount ----------------------------------------------------
MNT="$(mktemp -d /tmp/lcdiff-dmg.XXXXXX)"
cleanup() { hdiutil detach "$MNT" >/dev/null 2>&1 || true; rmdir "$MNT" 2>/dev/null || true; }
trap cleanup EXIT

hdiutil attach "$DMG" -nobrowse -quiet -mountpoint "$MNT"
SRC="$MNT/$APP_NAME"
if [[ ! -d "$SRC" ]]; then
  # Fall back to the first .app in the image (e.g. LCDiff-signed.app).
  SRC="$(ls -1d "$MNT"/*.app 2>/dev/null | head -1 || true)"
fi
[[ -n "$SRC" && -d "$SRC" ]] || { printf 'No .app bundle inside the DMG.\n' >&2; exit 1; }

if [[ -d "$APPS/$APP_NAME" ]]; then
  printf '==> Removing existing %s/%s\n' "$APPS" "$APP_NAME"
  rm -rf "$APPS/$APP_NAME"
fi
printf '==> Copying %s to %s\n' "$APP_NAME" "$APPS"
/usr/bin/ditto "$SRC" "$APPS/$APP_NAME"

# --- clear quarantine so Gatekeeper allows the unsigned app ------------------
printf '==> Clearing Gatekeeper quarantine\n'
xattr -dr com.apple.quarantine "$APPS/$APP_NAME" 2>/dev/null || true

# --- optional CLI launcher ---------------------------------------------------
if [[ "${LCDIFF_LINK_CLI:-0}" == "1" ]]; then
  BIN="/usr/local/bin/lcdiff"
  printf '==> Installing CLI launcher at %s (may prompt for sudo)\n' "$BIN"
  TMP="$(mktemp)"
  # `open -a` drops arguments when LCDiff is already running, so run the binary.
  cat > "$TMP" <<EOF
#!/usr/bin/env bash
app="$APPS/$APP_NAME/Contents/MacOS/lcdiff-desktop"
case "\${1:-}" in
  diff | -h | --help | -V | --version) exec "\$app" "\$@" ;;
esac
nohup "\$app" "\$@" >/dev/null 2>&1 &
EOF
  chmod 755 "$TMP"
  if [[ -w "$(dirname "$BIN")" ]]; then
    mv "$TMP" "$BIN"
  else
    # A clean Apple Silicon Mac has no /usr/local/bin.
    sudo mkdir -p "$(dirname "$BIN")"
    sudo mv "$TMP" "$BIN"
  fi
fi

printf '\nDone. Launch LCDiff from Spotlight/Launchpad, or run: open -a LCDiff\n'
