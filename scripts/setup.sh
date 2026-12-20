#!/usr/bin/env bash
# Idempotent setup and verification script for a fresh Fleacircus clone.
# Usage: scripts/setup.sh [--check] [--skip-install] [--no-desktop]
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

LIMEZU_DIR="${LIMEZU_DIR:-/opt/LimeZu}"
CHECK_ONLY=0
SKIP_INSTALL=0
NO_DESKTOP=0

usage() {
  cat <<'EOF'
Usage: scripts/setup.sh [options]

Set up Fleacircus from a fresh clone (or verify an existing install).

Options:
  --check         Read-only check of prerequisites, generated assets, build, and host hooks
  --skip-install  Skip `npm install` (keep existing node_modules and chrome-sandbox perms)
  --no-desktop    Skip installing the GNOME .desktop launcher and hicolor icons
  -h, --help      Show this help text and exit

Environment:
  LIMEZU_DIR      Path to paid LimeZu asset library (default: /opt/LimeZu)
EOF
}

for arg in "$@"; do
  case "$arg" in
    --check)
      CHECK_ONLY=1
      ;;
    --skip-install)
      SKIP_INSTALL=1
      ;;
    --no-desktop)
      NO_DESKTOP=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "[setup] ERROR: unknown option: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# Prefer Node 24.x from nvm when invoked with a minimal PATH
if ! node -p 'process.versions.node.split(".")[0]' 2>/dev/null | grep -qx '24'; then
  for cand in "$HOME"/.nvm/versions/node/v24.*/bin; do
    if [ -x "$cand/node" ]; then
      export PATH="$cand:$PATH"
      break
    fi
  done
fi

NODE24="$(command -v node || true)"
NODE24_OK=0
NODE_VER="missing"
if [ -n "$NODE24" ]; then
  NODE_VER="$("$NODE24" -v 2>/dev/null || echo "unknown")"
  if "$NODE24" -p 'process.versions.node.split(".")[0]' 2>/dev/null | grep -qx '24'; then
    NODE24_OK=1
  fi
fi

PYTHON_OK=0
PILLOW_OK=0
if command -v python3 >/dev/null 2>&1; then
  PYTHON_OK=1
  if python3 -c 'import PIL' >/dev/null 2>&1; then
    PILLOW_OK=1
  fi
fi

LIMEZU_OK=0
if [ -d "$LIMEZU_DIR" ]; then
  LIMEZU_OK=1
fi

KITTY_CONF="${XDG_CONFIG_HOME:-$HOME/.config}/kitty/kitty.conf"
AGY_HOOKS="$HOME/.gemini/config/hooks.json"
DESKTOP_FILE="${XDG_DATA_HOME:-$HOME/.local/share}/applications/fleacircus.desktop"

has_kitty_remote_control() {
  [ -f "$KITTY_CONF" ] && grep -Eq '^[[:space:]]*allow_remote_control[[:space:]]+' "$KITTY_CONF"
}

has_agy_hook() {
  [ "$NODE24_OK" -eq 1 ] && [ -f "$AGY_HOOKS" ] && "$NODE24" -e '
    const fs = require("node:fs");
    try {
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      process.exit(data && typeof data === "object" && data.fleacircus ? 0 : 1);
    } catch {
      process.exit(1);
    }
  ' "$AGY_HOOKS" >/dev/null 2>&1
}

if [ "$CHECK_ONLY" -eq 1 ]; then
  failures=0
  ok() { echo "[ok]      $1"; }
  warn() { echo "[warn]    $1"; }
  miss() {
    echo "[missing] $1"
    failures=$((failures + 1))
  }

  # 1. Node 24
  if [ "$NODE24_OK" -eq 1 ]; then
    ok "Node 24 ($NODE_VER)"
  else
    miss "Node 24 required (found $NODE_VER; install Node 24.x via nvm)"
  fi

  # 2. Python 3 + Pillow
  if [ "$PYTHON_OK" -eq 1 ] && [ "$PILLOW_OK" -eq 1 ]; then
    ok "Python 3 + Pillow"
  elif [ "$PYTHON_OK" -eq 0 ]; then
    miss "python3 not found (install python3 and python3-pil)"
  else
    miss "Pillow not found for python3 (install with: sudo apt install python3-pil  or  pip install pillow)"
  fi

  # 3. LimeZu directory
  if [ "$LIMEZU_OK" -eq 1 ]; then
    ok "LimeZu asset library ($LIMEZU_DIR)"
  else
    miss "LimeZu asset library not found at $LIMEZU_DIR (set LIMEZU_DIR=/path/to/LimeZu)"
  fi

  # 4. node_modules/
  if [ -d "$REPO_DIR/node_modules" ]; then
    ok "node_modules/ installed"
  else
    miss "node_modules/ missing (run: npm install)"
  fi

  # 5. Generated floor assets
  if [ -f "$REPO_DIR/assets/generated/floor_manifest.json" ]; then
    ok "Generated floor assets (assets/generated/floor_manifest.json)"
  else
    miss "Generated floor assets missing (run: npm run build:assets)"
  fi

  # 6. Generated app icon
  if [ -f "$REPO_DIR/assets/generated/icon.png" ]; then
    ok "Generated app icon (assets/generated/icon.png)"
  else
    miss "Generated app icon missing (run: npm run build:icon)"
  fi

  # 7. Compiled build
  if [ -f "$REPO_DIR/dist/src/electron/main.js" ] && [ -f "$REPO_DIR/dist/renderer/index.html" ]; then
    ok "Compiled build (dist/src/electron/main.js + dist/renderer/index.html)"
  else
    miss "Compiled build missing (run: npm run build)"
  fi

  # 8. agy hook
  if has_agy_hook; then
    ok "agy hook configured ($AGY_HOOKS)"
  else
    warn "agy hook not configured in $AGY_HOOKS (run: npm run setup:agy)"
  fi

  # 9. kitty Shift+Enter mapping
  if [ "$NODE24_OK" -eq 1 ] && "$NODE24" "$REPO_DIR/scripts/install-kitty-map.mjs" --check >/dev/null 2>&1; then
    ok "kitty Shift+Enter mapping ($KITTY_CONF)"
  else
    warn "kitty Shift+Enter mapping missing in $KITTY_CONF (run: npm run setup:kitty)"
  fi

  # 10. kitty allow_remote_control
  if has_kitty_remote_control; then
    ok "kitty allow_remote_control configured ($KITTY_CONF)"
  else
    warn "kitty allow_remote_control not set in $KITTY_CONF (recommended: allow_remote_control socket-only)"
  fi

  # 11. Desktop entry (Linux only)
  if [ "$(uname -s)" = "Linux" ]; then
    if [ -f "$DESKTOP_FILE" ]; then
      ok "Desktop entry installed ($DESKTOP_FILE)"
    else
      warn "Desktop entry not installed at $DESKTOP_FILE (run: npm run setup:desktop)"
    fi
  fi

  # 12. Linux Electron SUID sandbox
  if [ "$NODE24_OK" -eq 1 ]; then
    if "$NODE24" "$REPO_DIR/scripts/ensure-sandbox-perms.cjs" >/dev/null 2>&1; then
      ok "Electron chrome-sandbox SUID perms"
    else
      miss "Electron chrome-sandbox SUID perms (run: node scripts/ensure-sandbox-perms.cjs for exact sudo commands)"
    fi
  else
    miss "Cannot verify Electron chrome-sandbox SUID perms without Node 24"
  fi

  if [ "$failures" -eq 0 ]; then
    echo "[setup] Check passed."
    exit 0
  fi
  echo "[setup] Check failed ($failures missing required item(s))." >&2
  exit 1
fi

# Normal setup mode — fail fast on missing prerequisites
if [ "$NODE24_OK" -ne 1 ]; then
  echo "[setup] ERROR: Node 24.x is required (found $NODE_VER; install Node 24.x via nvm)." >&2
  exit 1
fi
if [ "$PYTHON_OK" -ne 1 ]; then
  echo "[setup] ERROR: python3 not found (install python3 and python3-pil)." >&2
  exit 1
fi
if [ "$PILLOW_OK" -ne 1 ]; then
  echo "[setup] ERROR: Pillow not found for python3. Install with: sudo apt install python3-pil (or pip install pillow)." >&2
  exit 1
fi
if [ "$LIMEZU_OK" -ne 1 ]; then
  echo "[setup] ERROR: LimeZu asset library not found at $LIMEZU_DIR. Place paid LimeZu packs at /opt/LimeZu or set LIMEZU_DIR=/path/to/LimeZu." >&2
  exit 1
fi

if [ "$SKIP_INSTALL" -eq 0 ]; then
  echo "[setup] Installing npm dependencies (deferring chrome-sandbox check until the end)…"
  FLEACIRCUS_SKIP_SANDBOX_CHECK=1 npm install
else
  echo "[setup] Skipping npm install (--skip-install)."
fi

echo "[setup] Rebuilding LimeZu floor assets and app icon…"
npm run build:assets
npm run build:icon

echo "[setup] Building server, preload, and renderer…"
npm run build

echo "[setup] Installing host integrations (agy hook, kitty Shift+Enter fallback)…"
npm run setup:agy
npm run setup:kitty

if [ "$(uname -s)" = "Linux" ] && [ "$NO_DESKTOP" -eq 0 ]; then
  echo "[setup] Installing GNOME desktop entry and icons…"
  npm run setup:desktop
fi

if command -v kitty >/dev/null 2>&1 && ! has_kitty_remote_control; then
  echo "[setup] WARN: $KITTY_CONF has no uncommented 'allow_remote_control' setting." >&2
  echo "[setup] WARN: Add 'allow_remote_control socket-only' to enable live kitty detach/reattach." >&2
fi

if ! command -v fleacircus >/dev/null 2>&1; then
  echo "[setup] TIP: Add $REPO_DIR/bin to PATH for manual CLI use:"
  echo "  export PATH=\"$REPO_DIR/bin:\$PATH\""
  echo "[setup] (Agents spawned by Fleacircus always get it on PATH automatically.)"
fi

if "$NODE24" "$REPO_DIR/scripts/ensure-sandbox-perms.cjs"; then
  echo "[setup] Setup complete. Launch with: npm run cockpit"
else
  echo "[setup] Assets, build, and host hooks are ready, but Electron chrome-sandbox still needs the two sudo commands printed above before running 'npm run cockpit'." >&2
  exit 1
fi
