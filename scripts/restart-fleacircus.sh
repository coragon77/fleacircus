#!/usr/bin/env bash
# Clean one-command restart for fleacircus.
#   scripts/restart-fleacircus.sh        -> restart hub + Electron (keeps live ptyd & agent PTYs)
#   scripts/restart-fleacircus.sh --all  -> restart ptyd + hub + Electron (auto-resumes all live agents!)
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

RESTART_ALL=0
if [ "${1:-}" = "--all" ]; then
  RESTART_ALL=1
  shift
fi

# Close Electron UI cleanly (leave daemons controlled below)
pkill -TERM -f "$REPO_DIR/node_modules/electron/dist/electron" 2>/dev/null || true

if [ "$RESTART_ALL" -eq 1 ]; then
  # Stop hub first so it does not race ptyd shutdown, then stop ptyd cleanly (shuttingDown suppresses pty.exit)
  pkill -TERM -f "$REPO_DIR/dist/src/hub/index.js" 2>/dev/null || true
  sleep 0.3
  pkill -TERM -f "$REPO_DIR/dist/src/ptyd/index.js" 2>/dev/null || true
  sleep 1
else
  pkill -TERM -f "$REPO_DIR/dist/src/hub/index.js" 2>/dev/null || true
  sleep 0.5
fi

exec "$REPO_DIR/scripts/launch-fleacircus.sh" "$@"
