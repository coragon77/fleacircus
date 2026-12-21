import { existsSync, readFileSync } from 'node:fs';
import { BUILTIN_DEFAULT_ARGS, ENGINES, type Engine } from '../shared/types.js';

export interface FleacircusConfig {
  defaultArgs?: Partial<Record<Engine, string[]>>;
}

/**
 * Per-engine approval/permission/trust flag keys. When an explicit spawn passes any flag from an
 * engine's set, default flags in the same set are skipped so explicit overrides never conflict.
 */
const APPROVAL_FLAGS_BY_ENGINE: Record<Engine, ReadonlySet<string>> = {
  claude: new Set([
    '--dangerously-skip-permissions',
    '--allow-dangerously-skip-permissions',
    '--permission-mode',
  ]),
  agy: new Set(['--dangerously-skip-permissions', '--mode', '--sandbox']),
  vibe: new Set(['--smart-approve', '--auto-approve', '--yolo', '--approval-policy']),
  pi: new Set(['--approve', '-a', '--no-approve', '-na']),
  omp: new Set(['--auto-approve', '--approval-mode']),
};

function flagKey(tok: string): string | null {
  if (!tok.startsWith('-') || tok === '-' || tok === '--') return null;
  const eq = tok.indexOf('=');
  return eq !== -1 ? tok.slice(0, eq) : tok;
}

/** Load `~/.config/fleacircus/config.json` (returns `{}` when absent or malformed). */
export function loadFleacircusConfig(configPath?: string): FleacircusConfig {
  if (!configPath || !existsSync(configPath)) return {};
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      process.stderr.write(`[hub] ignoring ${configPath}: expected a JSON object at top level\n`);
      return {};
    }
    const obj = raw as Record<string, unknown>;
    const rawDefaults = obj.defaultArgs;
    if (rawDefaults === undefined) return {};
    if (!rawDefaults || typeof rawDefaults !== 'object' || Array.isArray(rawDefaults)) {
      process.stderr.write(
        `[hub] ignoring defaultArgs in ${configPath}: expected an object keyed by engine\n`,
      );
      return {};
    }
    const defaultArgs: Partial<Record<Engine, string[]>> = {};
    const record = rawDefaults as Record<string, unknown>;
    for (const engine of ENGINES) {
      const val = record[engine];
      if (Array.isArray(val)) {
        const cleaned = val.filter(
          (item): item is string => typeof item === 'string' && item.length > 0,
        );
        defaultArgs[engine] = cleaned;
      }
    }
    return { defaultArgs };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[hub] failed to parse ${configPath}: ${msg}\n`);
    return {};
  }
}

/**
 * Resolve effective per-engine default CLI flags:
 * - When `configPath` is omitted (isolated tests), returns `{}` so host defaults never leak into tests.
 * - Otherwise starts from `BUILTIN_DEFAULT_ARGS` and overlays any engine explicitly configured in
 *   `config.json` (including `[]` to disable an engine's built-in default).
 */
export function resolveDefaultArgs(configPath?: string): Partial<Record<Engine, string[]>> {
  if (!configPath) return {};
  const fileDefaults = loadFleacircusConfig(configPath).defaultArgs ?? {};
  const out: Partial<Record<Engine, string[]>> = {};
  for (const engine of ENGINES) {
    const override = fileDefaults[engine];
    out[engine] = override !== undefined ? [...override] : [...BUILTIN_DEFAULT_ARGS[engine]];
  }
  return out;
}

/**
 * Merge per-engine `defaultArgs` ahead of `explicitArgs`:
 * - Explicit flags override same-named default flags (avoiding duplicates).
 * - Any explicit approval/permission/trust flag suppresses all approval/permission/trust flags
 *   from `defaultArgs` for that engine.
 */
export function mergeDefaultArgs(
  engine: Engine,
  defaultArgs: readonly string[],
  explicitArgs?: readonly string[],
): string[] {
  const explicit = explicitArgs ? [...explicitArgs] : [];
  if (defaultArgs.length === 0) return explicit;

  const approvalSet = APPROVAL_FLAGS_BY_ENGINE[engine];
  const explicitKeys = new Set<string>();
  let explicitOverridesApproval = false;
  for (const tok of explicit) {
    const key = flagKey(tok);
    if (!key) continue;
    explicitKeys.add(key);
    if (approvalSet.has(key)) explicitOverridesApproval = true;
  }

  const keptDefaults: string[] = [];
  for (let i = 0; i < defaultArgs.length; i++) {
    const tok = defaultArgs[i];
    if (tok === undefined) continue;
    const key = flagKey(tok);
    const hasInlineValue = key !== null && tok.includes('=');
    const next = defaultArgs[i + 1];
    const takesSeparateValue =
      key !== null && !hasInlineValue && next !== undefined && !next.startsWith('-');

    if (key !== null) {
      const skip = explicitKeys.has(key) || (explicitOverridesApproval && approvalSet.has(key));
      if (skip) {
        if (takesSeparateValue) i += 1;
        continue;
      }
    }
    keptDefaults.push(tok);
    if (takesSeparateValue && next !== undefined) {
      keptDefaults.push(next);
      i += 1;
    }
  }

  return [...keptDefaults, ...explicit];
}
