import { spawnSync } from 'node:child_process';
import { constants, accessSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

let cachedLoginEnv: Record<string, string> | null = null;

/**
 * Capture the user's login-shell environment once (so a desktop-launched Electron
 * sees nvm Node 24, claude, pi, vibe, agy, and kitty instead of plain `/usr/bin`).
 */
export function captureLoginEnv(forceRefresh = false): Record<string, string> {
  if (cachedLoginEnv && !forceRefresh) return { ...cachedLoginEnv };
  const fallback: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) fallback[k] = v;
  }

  try {
    const shell = process.env.SHELL || '/bin/bash';
    const res = spawnSync(shell, ['-lc', 'env -0'], {
      encoding: 'utf8',
      timeout: 3000,
      env: fallback,
    });
    if (res.status === 0 && res.stdout) {
      const parsed: Record<string, string> = {};
      for (const entry of res.stdout.split('\0')) {
        const eq = entry.indexOf('=');
        if (eq > 0) {
          parsed[entry.slice(0, eq)] = entry.slice(eq + 1);
        }
      }
      if (Object.keys(parsed).length > 0) {
        // Preserve any explicit runtime overrides passed to Electron (e.g. FLEACIRCUS_*).
        for (const [k, v] of Object.entries(fallback)) {
          if (k.startsWith('FLEACIRCUS_')) parsed[k] = v;
        }
        cachedLoginEnv = parsed;
        return { ...parsed };
      }
    }
  } catch {
    /* fall back to process.env below */
  }
  cachedLoginEnv = fallback;
  return { ...fallback };
}

function isExecutable(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function probeNodeMajor(bin: string): number | null {
  try {
    const res = spawnSync(bin, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      timeout: 2000,
    });
    if (res.status !== 0) return null;
    const major = Number.parseInt(res.stdout.trim().split('.')[0] ?? '', 10);
    return Number.isFinite(major) ? major : null;
  } catch {
    return null;
  }
}

/**
 * Prepend the resolved Node 24 bin directory to `PATH` so desktop-launched daemons
 * find both `node` v24 and global npm CLIs installed beside it (such as `claude`).
 */
export function withNodeBinOnPath(
  env: Record<string, string>,
  node24Bin: string,
): Record<string, string> {
  const binDir = dirname(node24Bin);
  const existing = (env.PATH || '').split(delimiter).filter(Boolean);
  const nextPath = [binDir, ...existing.filter((d) => d !== binDir)].join(delimiter);
  return { ...env, PATH: nextPath };
}

/**
 * Resolve a standalone Node 24.x executable from the login environment (never Electron's
 * `process.execPath`, never system v22, and pinned to major 24 to match compiled `node-pty` ABI).
 */
export function resolveNode24Binary(env: Record<string, string>): string {
  const candidates: string[] = [];
  if (env.FLEACIRCUS_NODE_BIN) candidates.push(env.FLEACIRCUS_NODE_BIN);
  for (const dir of (env.PATH || '').split(delimiter)) {
    if (dir) candidates.push(join(dir, 'node'));
  }
  // Check nvm v24 installs directly when bash -lc didn't source interactive ~/.bashrc
  try {
    const nvmRoot = join(env.HOME || homedir(), '.nvm', 'versions', 'node');
    const versions = readdirSync(nvmRoot)
      .filter((v) => v.startsWith('v24.'))
      .sort()
      .reverse();
    for (const v of versions) candidates.push(join(nvmRoot, v, 'bin', 'node'));
  } catch {
    /* no nvm dir */
  }

  const seen = new Set<string>();
  for (const bin of candidates) {
    if (seen.has(bin)) continue;
    seen.add(bin);
    if (!isExecutable(bin)) continue;
    const major = probeNodeMajor(bin);
    if (major === 24) return bin;
  }
  throw new Error(
    'Could not find a standalone Node 24.x binary on login PATH (set FLEACIRCUS_NODE_BIN).',
  );
}
