#!/usr/bin/env bash
# One-command launcher for fleacircus on DP-5 (2560x1440).
# Ensures assets + build exist, verifies chrome-sandbox perms, boots detached Node 24
# ptyd + hub if needed, and launches the thin Electron cockpit on DP-5.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

# Prefer Node 24.x from nvm when invoked from a desktop shortcut with a minimal PATH
if ! node -p 'process.versions.node.split(".")[0]' 2>/dev/null | grep -qx '24'; then
  for cand in "$HOME"/.nvm/versions/node/v24.*/bin; do
    if [ -x "$cand/node" ]; then
      export PATH="$cand:$PATH"
      break
    fi
  done
fi

NODE24="$(command -v node || true)"
if [ -z "$NODE24" ]; then
  echo "[fleacircus] ERROR: node not found on PATH (install Node 24.x via nvm)." >&2
  exit 1
fi
if ! "$NODE24" -p 'process.versions.node.split(".")[0]' | grep -qx '24'; then
  echo "[fleacircus] ERROR: Node 24.x is required (found $("$NODE24" -v))." >&2
  exit 1
fi

# Verify Linux Electron SUID sandbox before booting
"$NODE24" "$REPO_DIR/scripts/ensure-sandbox-perms.cjs"

# Auto-build assets, icon, or dist if missing
if [ ! -f "$REPO_DIR/assets/generated/floor_manifest.json" ]; then
  npm run build:assets
fi
if [ ! -f "$REPO_DIR/assets/generated/icon.png" ]; then
  python3 "$REPO_DIR/scripts/build-icon.py"
fi
if [ ! -f "$REPO_DIR/dist/src/electron/main.js" ] || [ ! -f "$REPO_DIR/dist/renderer/index.html" ]; then
  npm run build
fi

if [ "${1:-}" = "--check" ]; then
  echo "[fleacircus] launcher check OK (node=$("$NODE24" -v), repo=$REPO_DIR)"
  exit 0
fi

exec "$REPO_DIR/node_modules/.bin/electron" --class=fleacircus "$REPO_DIR" "$@"
