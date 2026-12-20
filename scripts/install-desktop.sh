#!/usr/bin/env bash
# Install the Fleacircus desktop entry and hicolor icons for Ubuntu GNOME dock/launcher.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
ICON_ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor"
DESKTOP_FILE="$APP_DIR/fleacircus.desktop"
SRC_ICON="$REPO_DIR/assets/generated/icon.png"

python3 "$REPO_DIR/scripts/build-icon.py"

mkdir -p "$APP_DIR" "$ICON_ROOT/512x512/apps" "$ICON_ROOT/256x256/apps"
cp "$SRC_ICON" "$ICON_ROOT/512x512/apps/fleacircus.png"
python3 "$REPO_DIR/scripts/build-icon.py" --size 256 --out "$ICON_ROOT/256x256/apps/fleacircus.png"

cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=Fleacircus
Comment=Visual work cockpit for parallel CLI coding agents
Exec=$REPO_DIR/scripts/launch-fleacircus.sh
Icon=fleacircus
Terminal=false
Categories=Development;
StartupWMClass=fleacircus
StartupNotify=true
EOF
chmod 755 "$DESKTOP_FILE"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$APP_DIR" 2>/dev/null || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "$ICON_ROOT" 2>/dev/null || true
fi

echo "[fleacircus] installed $DESKTOP_FILE and icons under $ICON_ROOT"
