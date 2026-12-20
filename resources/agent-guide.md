# Fleacircus Agent Guide

## overview
Fleacircus is the operator's multi-agent office cockpit (18 desks, engines: `claude`, `agy`, `pi`, `omp`, `vibe`).
Every agent is an ordinary peer using the `fleacircus` CLI on `PATH`.
- **Spawning rule ("agent" vs "subagent"):** Whenever the operator asks for an **"agent"** (or "peer", "worker", "second opinion") — even for same-engine work, research, or reviews — ALWAYS spawn a Fleacircus peer with `fleacircus agent spawn`. Never substitute built-in subagent tools (`Agent`, `invoke_subagent`, etc.).
- Use your built-in subagent tool only when the operator explicitly says **"subagent"** (or when a skill / unprompted internal read-only lookup needs one).
- Never fall back to `kitty`, `tmux`, or handoff skills to launch or talk to peers.

## agent
Manage peer agents on the cockpit floor (18 desks max).

Defaults & conventions:
- **Naming:** omit `[name]` (recommended) so the hub auto-picks an unused office character name with its matching avatar (e.g. `Adam`, `Clara`, `Dan`, `Lucy`) and prints `spawned <id> ...`. If you pass a name, use a plain human first name — never functional slugs like `billing-reviewer` or `helper-1`.
- `--engine` defaults to `claude`; `--cwd` defaults to your current working directory.
- **Omit `--model` by default** so each CLI uses the operator's configured default. Pass `--model` only when the operator explicitly names a model — never invent versioned aliases.
- **Per-engine defaults (`~/.config/fleacircus/config.json`):** `hub` automatically prepends `defaultArgs[engine]` (for example each CLI's preferred approval/trust flag) on every spawn — you do not need to pass `--dangerously-skip-permissions` or `--smart-approve` manually. Explicit flags after `--` override conflicting defaults; pass `--no-defaults` before `--` only when the operator asks for a vanilla/prompted session.
- **Engine-specific flags go after `--`** (unknown flags before `--` are rejected):
  - `claude`: `--model <alias|id>` (`opus`, `sonnet`, `haiku`, `fable`), effort via `-- --effort <low|medium|high|xhigh|max>`.
  - `agy`: `--model <id>` (from `agy models`), effort via `-- --effort <low|medium|high|xhigh|max>`.
  - `pi`: `--model <provider/model[:effort]>`, or `-- --thinking <level>`.
  - `omp`: `--model <fuzzy|provider/model>`, `-- --thinking <level>`, `-- --approval-mode=<always-ask|always-ask-cached|write|yolo>`.
  - `vibe`: `--model <alias>` (translated to `VIBE_ACTIVE_MODEL`), or `-- --thinking <level>` (new sessions only).
- Put multi-paragraph briefs in a file and pass `--prompt-file <path>`.
- Resume a closed session under its original name with `fleacircus agent resume <name|session-prefix>`.
- Kill temporary peers you spawned once their task or review is finished so desks stay free.

## mail
Exchange peer messages and drain your inbox.

Notes:
- Busy agents receive unread mail automatically via turn hooks; idle agents (embedded or detached in kitty) receive an automatic wake.
- Pass comma-separated `--to a,b` to send wakeable mail to multiple peers, or `--cc c,d` to copy peers passively as non-waking `fyi` messages (shared context without token storms).
- Delivered mail blocks include the exact `fleacircus mail --to <sender> --re <id>` reply command. Replying with `--re <id>` automatically marks `#id` read.
- Use `--file <path>` for multi-paragraph markdown messages instead of shell-quoting inline text.
- `--wait` blocks up to `--timeout` seconds (default 90) for a `--re` reply; on timeout the reply still arrives later as normal mail. Avoid multi-minute `--wait` from a coordinator when async wake works — long waits let your own prompt cache expire.
- Keep inline messages under 4 KB. When linking to a full report file on disk, keep the mail body to a tight 5–10 line verdict plus the file path so you do not duplicate the report.

## status
Run `fleacircus status` to check hub health, active agents, and desks.

## recipes
Second opinion from a peer (for example Claude on `fable` with `xhigh` effort):
1. Write a short brief to a temp/scratch file asking the peer to save any long report to a file and send a concise summary back via `fleacircus mail --to <your-id> --file <summary-file>` (or inline).
2. Spawn the peer without a name so the hub picks an unused office character (note the printed `<id>`, e.g. `dan`):
   `fleacircus agent spawn --engine claude --model fable --prompt-file /tmp/review-brief.md -- --effort xhigh`
3. End your turn and let the peer work asynchronously — no redundant follow-up mail needed; when it mails you back, the hub wakes your session with the reply inline. (Use `fleacircus mail --to dan --wait --timeout 90 "<follow-up>"` only for short synchronous follow-ups.)
4. Clean up the temporary desk once done:
   `fleacircus agent kill dan`

## etiquette
- Run `fleacircus help <topic>` (`overview`, `agent`, `mail`, `status`, `recipes`, `etiquette`; aliases: `spawn`, `inbox`) for a single section.
- Need the operator's answer or approval? End your reply with a direct question to them (Fleacircus marks you with `!` automatically). A reply without a question counts as done — skip courtesy closing questions.
- Keep mail concise; link files instead of pasting large diffs.
