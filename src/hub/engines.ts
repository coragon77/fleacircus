import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureSecureDir } from '../shared/protocol.js';
import { ENGINES, type Engine } from '../shared/types.js';

export interface EngineTraits {
  /** How unread mail wakes an idle session: native extension API (`pi`/`omp`) or guarded PTY wake. */
  idleDelivery: 'native' | 'pty';
  /** Positive boot/restore readiness signal that resolves `atPrompt` after process launch. */
  bootEvidence: 'session_start' | 'state_update' | 'native';
  /** Whether `prompt_submit` drains unread mail inline (`claude`/`vibe`). */
  drainsMailOnPromptSubmit: boolean;
  /** How the harness orientation cheat-sheet is delivered (`system_prompt` vs `pre_invocation` hook). */
  orientationDelivery: 'system_prompt' | 'pre_invocation';
  /** Require DEC mode 2004 (bracketed paste) enabled in ptyd before typing a PTY wake. */
  requireBracketedPaste: boolean;
}

export const ENGINE_TRAITS: Record<Engine, EngineTraits> = {
  claude: {
    idleDelivery: 'pty',
    bootEvidence: 'session_start',
    drainsMailOnPromptSubmit: true,
    orientationDelivery: 'system_prompt',
    requireBracketedPaste: false,
  },
  agy: {
    idleDelivery: 'pty',
    bootEvidence: 'state_update',
    drainsMailOnPromptSubmit: false,
    orientationDelivery: 'pre_invocation',
    requireBracketedPaste: true,
  },
  pi: {
    idleDelivery: 'native',
    bootEvidence: 'native',
    drainsMailOnPromptSubmit: false,
    orientationDelivery: 'system_prompt',
    requireBracketedPaste: false,
  },
  omp: {
    idleDelivery: 'native',
    bootEvidence: 'native',
    drainsMailOnPromptSubmit: false,
    orientationDelivery: 'system_prompt',
    requireBracketedPaste: false,
  },
  vibe: {
    idleDelivery: 'pty',
    bootEvidence: 'session_start',
    drainsMailOnPromptSubmit: true,
    orientationDelivery: 'system_prompt',
    requireBracketedPaste: false,
  },
};

export interface EngineLaunchSpec {
  file: string;
  args: string[];
  env: Record<string, string>;
  launchSubdir: string;
}

/** Resolve the fleacircus repository root from either src/ or dist/. */
export function resolveRepoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // dist/src/hub -> repo root is 3 levels up; src/hub -> 2 levels up
  const threeUp = join(here, '..', '..', '..');
  if (existsSync(join(threeUp, 'resources', 'detach-client.cjs'))) return threeUp;
  return join(here, '..', '..');
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Build the exact Claude per-launch --settings JSON (zero touch to ~/.claude/settings.json). */
/** Build per-launch Claude Code `--settings` JSON wiring all lifecycle hooks. */
export function buildClaudeSettingsJson(
  nodeBin: string,
  hookScript: string,
): Record<string, unknown> {
  const cmd = (ev: string) => `${shellQuote(nodeBin)} ${shellQuote(hookScript)} ${ev}`;
  const entry = (ev: string) => [{ hooks: [{ type: 'command', command: cmd(ev), timeout: 5 }] }];
  const toolEntry = (ev: string) => [
    { matcher: '*', hooks: [{ type: 'command', command: cmd(ev), timeout: 5 }] },
  ];
  return {
    hooks: {
      SessionStart: entry('SessionStart'),
      SessionEnd: entry('SessionEnd'),
      UserPromptSubmit: entry('UserPromptSubmit'),
      PreToolUse: toolEntry('PreToolUse'),
      PostToolUse: toolEntry('PostToolUse'),
      PostToolUseFailure: toolEntry('PostToolUseFailure'),
      Notification: entry('Notification'),
      Stop: entry('Stop'),
      StopFailure: entry('StopFailure'),
      SubagentStart: entry('SubagentStart'),
      SubagentStop: entry('SubagentStop'),
      TeammateIdle: entry('TeammateIdle'),
    },
  };
}

/** Build the exact Vibe 3.1.5 hooks.toml (verified against vibe.core.hooks.config.load_hooks_file). */
/** Build a Vibe 3.1.5 `hooks.toml` wiring lifecycle and post_agent mail hooks. */
export function buildVibeHooksToml(nodeBin: string, hookScript: string): string {
  const mk = (name: string, type: string) => {
    const command = `${shellQuote(nodeBin)} ${shellQuote(hookScript)} ${type}`;
    return [
      '[[hooks]]',
      `name = ${JSON.stringify(`fleacircus-${name}`)}`,
      `type = ${JSON.stringify(type)}`,
      `command = ${JSON.stringify(command)}`,
      'timeout = 5.0',
      '',
    ].join('\n');
  };
  return [
    mk('session-start', 'session_start'),
    mk('pre-agent', 'pre_agent'),
    mk('pre-tool', 'pre_tool'),
    mk('post-tool', 'post_tool'),
    mk('post-agent', 'post_agent'),
    mk('notification', 'notification'),
  ].join('\n');
}

/**
 * Prepare an isolated per-launch VIBE_HOME that symlinks auth/config/skills from ~/.vibe
 * and injects an ephemeral hooks.toml (zero modification to ~/.vibe).
 */
/** Create an isolated per-launch `VIBE_HOME` symlinking `~/.vibe` entries plus our `hooks.toml` and `AGENTS.md`. */
export function prepareVibeHome(
  targetDir: string,
  nodeBin: string,
  hookScript: string,
  sourceVibeHome = join(homedir(), '.vibe'),
  orientation?: string,
): void {
  ensureSecureDir(targetDir);
  if (existsSync(sourceVibeHome)) {
    for (const entry of readdirSync(sourceVibeHome)) {
      if (entry === 'hooks.toml' || entry === 'AGENTS.md') continue;
      const src = join(sourceVibeHome, entry);
      const dst = join(targetDir, entry);
      if (!existsSync(dst)) {
        try {
          symlinkSync(src, dst);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw err;
          }
        }
      }
    }
  }
  writeFileSync(join(targetDir, 'hooks.toml'), buildVibeHooksToml(nodeBin, hookScript), 'utf8');

  // Unlink any pre-existing symlink before writing so we NEVER write through to global AGENTS.md!
  const agentsDst = join(targetDir, 'AGENTS.md');
  rmSync(agentsDst, { force: true });
  const agentsSrc = join(sourceVibeHome, 'AGENTS.md');
  let sourceContent = '';
  let sourceLabel = agentsSrc;
  if (existsSync(agentsSrc)) {
    try {
      sourceLabel = realpathSync(agentsSrc);
    } catch {
      sourceLabel = agentsSrc;
    }
    sourceContent = readFileSync(agentsSrc, 'utf8').trimEnd();
  }
  const parts: string[] = [
    `<!-- Fleacircus per-launch user instructions (source: ${sourceLabel}) -->`,
  ];
  if (sourceContent) {
    parts.push(sourceContent);
  }
  if (orientation?.trim()) {
    parts.push(`## Fleacircus Harness\n\n${orientation.trim()}`);
  }
  writeFileSync(agentsDst, `${parts.join('\n\n')}\n`, 'utf8');
}

/** Read the operator's configured `title.command` from `~/.gemini/antigravity-cli/settings.json` (expanding `~/`). */
export function readAgyUserTitleCommand(
  settingsPath = join(homedir(), '.gemini', 'antigravity-cli', 'settings.json'),
): string | null {
  if (!existsSync(settingsPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      title?: { type?: unknown; command?: unknown };
    };
    if (parsed?.title?.type !== 'command' || typeof parsed.title.command !== 'string') return null;
    const cmd = parsed.title.command.trim();
    if (!cmd) return null;
    return cmd.startsWith('~/') ? `${homedir()}/${cmd.slice(2)}` : cmd;
  } catch {
    return null;
  }
}

function hasExplicitSettingsFlag(args?: readonly string[]): boolean {
  if (!args || args.length === 0) return false;
  return args.some((tok) => tok === '--settings' || tok.startsWith('--settings='));
}

/** Build the global ~/.gemini/config/hooks.json entry for `agy` with 1 ms `sh` guard (D3). */
/** Build the `fleacircus` named hook entry for `~/.gemini/config/hooks.json` with a 1ms sh guard. */
export function buildAgyHookEntry(nodeBin: string, hookScript: string): Record<string, unknown> {
  const guarded = (ev: string) =>
    `[ -z "$FLEACIRCUS_SOCK" ] && printf '{}\\n' && exit 0; exec ${shellQuote(nodeBin)} ${shellQuote(hookScript)} ${ev}`;
  const flat = (ev: string) => [{ type: 'command', command: guarded(ev), timeout: 5 }];
  const grouped = (ev: string) => [
    { matcher: '*', hooks: [{ type: 'command', command: guarded(ev), timeout: 5 }] },
  ];
  // Real agy events per installed hooks.md; PreToolUse is intentionally omitted so we never gate permissions.
  return {
    enabled: true,
    SessionStart: flat('SessionStart'),
    PostToolUse: grouped('PostToolUse'),
    PreInvocation: flat('PreInvocation'),
    PostInvocation: flat('PostInvocation'),
    Stop: flat('Stop'),
  };
}

/**
 * Extract `--model <val>` or `--model=<val>` from engine extraArgs and return both the
 * parsed model string and the remaining args (needed for `vibe`, which has no `--model` CLI flag).
 */
export function stripModelFromArgs(args?: readonly string[]): {
  model: string | null;
  rest: string[];
} {
  if (!args || args.length === 0) return { model: null, rest: [] };
  let model: string | null = null;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const tok = args[i] ?? '';
    if (tok === '--model') {
      const next = args[i + 1]?.trim();
      if (next && !model) model = next;
      if (i + 1 < args.length) i += 1;
      continue;
    }
    if (tok.startsWith('--model=')) {
      const val = tok.slice('--model='.length).trim();
      if (val && !model) model = val;
      continue;
    }
    rest.push(tok);
  }
  return { model, rest };
}

/** Parse `--model <val>` or `--model=<val>` from engine extraArgs for UI tooltips. */
export function extractModelFromArgs(args?: readonly string[]): string | null {
  return stripModelFromArgs(args).model;
}

/** Compact always-on inline harness orientation cheat-sheet injected across all engines. */
export function buildOrientationPrompt(agentId: string, cwd?: string): string {
  const where = cwd ? ` (cwd ${cwd})` : '';
  const engineList = ENGINES.join('|');
  return [
    `You are agent "${agentId}" in Fleacircus, the operator's multi-agent cockpit${where}.`,
    'Spawning rule: When the operator asks for an "agent" (or "peer", "worker", "second opinion") — even for same-engine work, research, or reviews — ALWAYS run `fleacircus agent spawn`; never substitute built-in subagent tools (`Agent`, `invoke_subagent`, etc.). Use built-in subagents when the operator explicitly says "subagent" (or when a skill / unprompted internal lookup needs one). Never fall back to kitty, tmux, or handoff skills.',
    `- \`fleacircus agent spawn [name] [--engine ${engineList}] [--model <name>] [--cwd <dir>] [--prompt <text>|--prompt-file <path>] [-- <extraArgs...>]\``,
    '  Defaults: omit `[name]` (hub auto-picks an office name and prints `spawned <id>`; if passed, use a plain first name), `--engine` defaults to `claude`, `--cwd` defaults to your cwd, omit `--model` unless asked, and per-engine approval/trust flags from config.json are applied automatically (do not pass permission flags manually; use `--no-defaults` only if asked for a prompted session).',
    '  Models & engine flags (flags go after `--`): `claude` `--model opus|sonnet|haiku|fable` / `-- --effort <low|medium|high|xhigh|max>`; `agy` `--model <id>` / `-- --effort <level>`; `pi` `--model <provider/model[:effort]>` / `-- --thinking <level>`; `omp`/`vibe` `--model <name>` / `-- --thinking <level>`. Use `--prompt-file` for multi-paragraph briefs.',
    `  Async handoff: tell the peer to reply via \`fleacircus mail --to ${agentId}\`, run \`fleacircus agent spawn\` directly, then end your turn — Fleacircus wakes you automatically when the reply arrives (no polling).`,
    '- `fleacircus agent list`, `fleacircus agent resume <name|id>`, `fleacircus agent kill <id>` (kill temporary peers when done), `fleacircus status`.',
    '- `fleacircus mail --to <id[,id...]> [--cc <id[,id...]>] [--re <mailId>] [--file <path> | <msg>]`, `fleacircus inbox [--peek]`.',
    '  Unread mail arrives automatically via turn hooks (idle peers wake automatically). Keep mail under 4 KB: for long reports, write a file and send a 5-10 line verdict + path.',
    "- Need the operator's answer or approval? End your reply with a direct question to them. A reply without a question counts as done (skip courtesy closing questions).",
    '- Everything needed for normal spawn, mail, resume, and kill is above — run commands directly without calling `fleacircus help` first (`fleacircus help [topic]` is only for rare flags like `--seat`, `--skin`, or `--wait`).',
  ].join('\n');
}

const SESSION_VALUE_FLAGS = new Set([
  '--session-id',
  '--resume',
  '-r',
  '--restore',
  '--conversation',
  '--session',
]);
const SESSION_BOOL_FLAGS = new Set(['--continue', '-c']);

/** Return true if extraArgs already specifies an explicit session/resume/continue flag. */
export function hasExplicitSessionFlag(args?: readonly string[]): boolean {
  if (!args || args.length === 0) return false;
  for (const tok of args) {
    if (SESSION_VALUE_FLAGS.has(tok) || SESSION_BOOL_FLAGS.has(tok)) return true;
    for (const vf of SESSION_VALUE_FLAGS) {
      if (tok.startsWith(`${vf}=`)) return true;
    }
  }
  return false;
}

/** Strip session/resume/continue flags from extraArgs before injecting an explicit `--resume`. */
function stripSessionFlags(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const tok = args[i] ?? '';
    if (SESSION_BOOL_FLAGS.has(tok)) continue;
    if (SESSION_VALUE_FLAGS.has(tok)) {
      if (i + 1 < args.length && !(args[i + 1] ?? '').startsWith('-')) {
        i += 1;
      }
      continue;
    }
    let matchedEq = false;
    for (const vf of SESSION_VALUE_FLAGS) {
      if (tok.startsWith(`${vf}=`)) {
        matchedEq = true;
        break;
      }
    }
    if (matchedEq) continue;
    out.push(tok);
  }
  return out;
}

/** Build argv, env, and per-launch config files for one of the four supported engines. */
export function buildEngineLaunch(o: {
  agentId: string;
  engine: Engine;
  launchDir: string;
  hooksSock: string;
  hubSock: string;
  cwd?: string;
  model?: string;
  sessionId?: string;
  resumeSessionId?: string;
  /** When true (History / `agent resume`), use strict engine flags (`pi --session <id>`) that fail instead of creating an empty session. */
  resumeStrict?: boolean;
  prompt?: string;
  promptFile?: string;
  extraArgs?: string[];
  repoRoot?: string;
  nodeBin?: string;
  sourceVibeHome?: string;
  agySettingsPath?: string;
}): EngineLaunchSpec {
  const repoRoot = o.repoRoot ?? resolveRepoRoot();
  const nodeBin = o.nodeBin ?? process.execPath;
  const resourcesDir = join(repoRoot, 'resources');
  const binDir = join(repoRoot, 'bin');
  const safeId = o.agentId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const launchSubdir = join(o.launchDir, safeId);
  mkdirSync(launchSubdir, { recursive: true, mode: 0o700 });

  const currentPath = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  const baseEnv: Record<string, string> = {
    FLEACIRCUS_SOCK: o.hooksSock,
    FLEACIRCUS_HUB_SOCK: o.hubSock,
    FLEACIRCUS_AGENT_ID: o.agentId,
    PATH: currentPath.includes(binDir) ? currentPath : `${binDir}:${currentPath}`,
  };

  const extra = o.extraArgs ?? [];
  const { model: argModel, rest: extraWithoutModel } = stripModelFromArgs(extra);
  const explicitModel = o.model?.trim() || null;
  const effectiveModel = explicitModel ?? argModel;
  // Normalize explicit `o.model` and passthrough `--model` through one path so CLI args
  // and `agents.model` always agree across all four engines.
  const cliModelArgs = effectiveModel ? ['--model', effectiveModel] : [];
  const resumeId = o.resumeSessionId?.trim() || null;
  const initialSessionId = !resumeId ? o.sessionId?.trim() || null : null;
  const userSetSession = hasExplicitSessionFlag(extraWithoutModel);
  const launchExtra = resumeId ? stripSessionFlags(extraWithoutModel) : extraWithoutModel;
  const promptFileTrim = o.promptFile?.trim();
  // Never re-execute an initial prompt when auto-resuming an existing session.
  const effectivePrompt = resumeId
    ? undefined
    : promptFileTrim
      ? `Read ${resolve(o.cwd ?? process.cwd(), promptFileTrim)} and act on it.`
      : o.prompt?.trim() || undefined;
  const orientation = buildOrientationPrompt(o.agentId, o.cwd);

  switch (o.engine) {
    case 'claude': {
      const settingsPath = join(launchSubdir, 'claude-settings.json');
      const json = buildClaudeSettingsJson(nodeBin, join(resourcesDir, 'claude-hook.mjs'));
      writeFileSync(settingsPath, `${JSON.stringify(json, null, 2)}\n`, 'utf8');
      const sessionArgs = resumeId
        ? ['--resume', resumeId]
        : initialSessionId && !userSetSession
          ? ['--session-id', initialSessionId]
          : [];
      return {
        file: 'claude',
        args: [
          '--settings',
          settingsPath,
          '--append-system-prompt',
          orientation,
          ...sessionArgs,
          ...cliModelArgs,
          ...launchExtra,
          ...(effectivePrompt ? [effectivePrompt] : []),
        ],
        env: baseEnv,
        launchSubdir,
      };
    }

    case 'pi': {
      const sessionArgs = resumeId
        ? [o.resumeStrict ? '--session' : '--session-id', resumeId]
        : initialSessionId && !userSetSession
          ? ['--session-id', initialSessionId]
          : [];
      return {
        file: 'pi',
        args: [
          '-e',
          join(resourcesDir, 'pi-hook-ext.mjs'),
          '--append-system-prompt',
          orientation,
          ...sessionArgs,
          ...cliModelArgs,
          ...launchExtra,
          ...(effectivePrompt ? [effectivePrompt] : []),
        ],
        env: baseEnv,
        launchSubdir,
      };
    }

    case 'omp': {
      const sessionArgs = resumeId ? ['--resume', resumeId] : [];
      return {
        file: 'omp',
        args: [
          '-e',
          join(resourcesDir, 'omp-hook-ext.mjs'),
          '--append-system-prompt',
          orientation,
          ...sessionArgs,
          ...cliModelArgs,
          ...launchExtra,
          ...(effectivePrompt ? [effectivePrompt] : []),
        ],
        env: baseEnv,
        launchSubdir,
      };
    }

    case 'agy': {
      const sessionArgs = resumeId ? ['--resume', resumeId] : [];
      const stateFile = join(launchSubdir, 'agy-title-state');
      rmSync(stateFile, { force: true });
      const userTitleCmd = readAgyUserTitleCommand(o.agySettingsPath);
      const settingsArgs: string[] = [];
      if (!hasExplicitSettingsFlag(launchExtra)) {
        const settingsPath = join(launchSubdir, 'agy-settings.json');
        const shimScript = join(resourcesDir, 'agy-title-shim.sh');
        writeFileSync(
          settingsPath,
          `${JSON.stringify({ title: { type: 'command', command: shellQuote(shimScript) } }, null, 2)}\n`,
          'utf8',
        );
        settingsArgs.push('--settings', settingsPath);
      }
      return {
        file: 'agy',
        args: [
          ...settingsArgs,
          ...sessionArgs,
          ...cliModelArgs,
          ...launchExtra,
          ...(effectivePrompt ? ['-i', effectivePrompt] : []),
        ],
        env: {
          ...baseEnv,
          FLEACIRCUS_NODE_BIN: nodeBin,
          FLEACIRCUS_AGY_HOOK_SCRIPT: join(resourcesDir, 'agy-hook.mjs'),
          FLEACIRCUS_AGY_STATE_FILE: stateFile,
          ...(userTitleCmd ? { FLEACIRCUS_AGY_USER_TITLE_CMD: userTitleCmd } : {}),
        },
        launchSubdir,
      };
    }

    case 'vibe': {
      // Translate model override into VIBE_ACTIVE_MODEL so both fresh and resumed sessions inherit it.
      const vibeHome = join(launchSubdir, 'vibe-home');
      prepareVibeHome(
        vibeHome,
        nodeBin,
        join(resourcesDir, 'vibe-hook.mjs'),
        o.sourceVibeHome,
        orientation,
      );
      const sessionArgs = resumeId ? ['--resume', resumeId] : [];
      return {
        file: 'vibe',
        args: [...sessionArgs, ...launchExtra, ...(effectivePrompt ? [effectivePrompt] : [])],
        env: {
          ...baseEnv,
          VIBE_HOME: vibeHome,
          ...(effectiveModel ? { VIBE_ACTIVE_MODEL: effectiveModel } : {}),
        },
        launchSubdir,
      };
    }
  }
}

/** Remove an agent's ephemeral launch directory after its PTY exits. */
export function cleanupLaunchDir(launchDir: string, agentId: string): void {
  const safeId = agentId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const sub = join(launchDir, safeId);
  try {
    rmSync(sub, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}
