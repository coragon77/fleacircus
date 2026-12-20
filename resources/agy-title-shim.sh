#!/bin/sh
# Fleacircus agy title shim: forwards agent_state / tool_confirmation_pending transitions to
# hooks.sock (zero Node startup on unchanged ticks) and relays stdin to the operator's
# configured agy title command so window titles keep working untouched.

payload="$(cat)"

if [ -n "$FLEACIRCUS_SOCK" ] && [ -n "$FLEACIRCUS_AGENT_ID" ] && [ -n "$FLEACIRCUS_AGY_STATE_FILE" ]; then
  st="$(printf '%s' "$payload" | LC_ALL=C grep -oE '"agent_state"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n 1)"
  cf="$(printf '%s' "$payload" | LC_ALL=C grep -oE '"tool_confirmation_pending"[[:space:]]*:[[:space:]]*(true|false)' | head -n 1)"
  cv="$(printf '%s' "$payload" | LC_ALL=C grep -oE '"(conversation_id|session_id)"[[:space:]]*:[[:space:]]*"[^"]*"' | head -n 1)"
  ct="$(printf '%s' "$payload" | LC_ALL=C grep -oE '"conversation_title"[[:space:]]*:[[:space:]]*"([^"\\]|\\.)*"' | head -n 1)"
  sig="${st}|${cf}|${cv}|${ct}"

  prev=""
  if [ -f "$FLEACIRCUS_AGY_STATE_FILE" ]; then
    prev="$(cat "$FLEACIRCUS_AGY_STATE_FILE" 2>/dev/null || true)"
  fi
  if [ "$sig" != "|||" ] && [ "$sig" != "$prev" ]; then
    if [ -n "$FLEACIRCUS_NODE_BIN" ] && [ -n "$FLEACIRCUS_AGY_HOOK_SCRIPT" ]; then
      if printf '%s' "$payload" | "$FLEACIRCUS_NODE_BIN" "$FLEACIRCUS_AGY_HOOK_SCRIPT" StateUpdate >/dev/null 2>&1; then
        printf '%s' "$sig" > "$FLEACIRCUS_AGY_STATE_FILE" 2>/dev/null || true
      fi
    fi
  fi
fi

if [ -n "$FLEACIRCUS_AGY_USER_TITLE_CMD" ]; then
  printf '%s' "$payload" | sh -c "$FLEACIRCUS_AGY_USER_TITLE_CMD"
  exit $?
fi

printf 'agy · %s\n' "${FLEACIRCUS_AGENT_ID:-session}"
