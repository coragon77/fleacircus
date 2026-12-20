import { existsSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureSecureDir } from '../shared/protocol.js';
import {
  DEFAULT_SKIN_ROSTER,
  SKIN_COUNT,
  pickAvailableCharacter,
  pickDefaultSkin,
} from '../shared/skins.js';
import {
  type AgentRecord,
  type AgentState,
  DEFAULT_SEAT_ORDER,
  DESK_CAPACITY,
  type Engine,
  type EventRecord,
  type MailKind,
  type MailListResult,
  type MailRecord,
  type SessionListResult,
  type SessionRecord,
} from '../shared/types.js';
import { ENGINE_TRAITS } from './engines.js';

const DEFAULT_IN_FLIGHT_TTL_MS = 15_000;
const DEFAULT_MAX_INLINE_BYTES = 4096;
const MAX_ORIENTED_SESSIONS = 32;
const MAX_SESSION_TITLE_CHARS = 160;
const MAX_PROMPT_PREVIEW_CHARS = 200;
const DEFAULT_SESSION_LIST_LIMIT = 200;
const DEFAULT_MAIL_LIST_LIMIT = 200;
const MAX_MAIL_LIST_LIMIT = 500;
const MAX_SESSION_LIST_LIMIT = 500;
const LEADING_SESSION_TITLE_ICON_RE = /^(?:[\u2800-\u28ff✳✦●○◆◇•·⏳🔄✓✔?!])+\s+/u;
const GENERIC_SESSION_TITLES = new Set([
  'claude',
  'claude code',
  'agy',
  'antigravity',
  'pi',
  'omp',
  'vibe',
  'agy · session',
]);

function collapseSingleLine(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    out += code < 32 || code === 127 ? ' ' : raw[i];
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Clean a raw OSC or structured conversation title for durable persistence in `sessions.title`.
 * Strips leading CLI state glyphs (`✦`, `●`, `?`, `!`, braille spinners), strips redundant
 * trailing ` (<cwd basename>)`, and rejects generic placeholders like `agy · <workspace>`.
 */
export function sanitizeSessionTitle(
  raw: string | null | undefined,
  opts?: { engine?: Engine; agentId?: string; cwd?: string },
): string | null {
  if (typeof raw !== 'string') return null;
  let clean = collapseSingleLine(raw).replace(LEADING_SESSION_TITLE_ICON_RE, '').trim();
  if (!clean) return null;

  const cwdBase = opts?.cwd ? basename(opts.cwd.replace(/[\\/]+$/, '')) : '';
  if (cwdBase && cwdBase !== '~') {
    const suffix = ` (${cwdBase})`;
    if (clean.length > suffix.length && clean.toLowerCase().endsWith(suffix.toLowerCase())) {
      clean = clean.slice(0, -suffix.length).trim();
    }
  }
  if (!clean) return null;

  const lower = clean.toLowerCase();
  if (GENERIC_SESSION_TITLES.has(lower)) return null;
  if (cwdBase && lower === cwdBase.toLowerCase()) return null;
  if (opts?.engine) {
    const eng = opts.engine.toLowerCase();
    if (lower === eng) return null;
    if (opts.agentId && lower === `${eng} · ${opts.agentId.toLowerCase()}`) return null;
    if (cwdBase && lower === `${eng} · ${cwdBase.toLowerCase()}`) return null;
  }
  if (lower.startsWith('agy · ')) {
    const tail = lower.slice('agy · '.length).trim();
    if (
      !tail ||
      tail === 'session' ||
      tail === '~' ||
      (opts?.agentId && tail === opts.agentId.toLowerCase()) ||
      (cwdBase && tail === cwdBase.toLowerCase())
    ) {
      return null;
    }
  }

  if (clean.length > MAX_SESSION_TITLE_CHARS) {
    clean = `${clean.slice(0, MAX_SESSION_TITLE_CHARS - 1).trimEnd()}…`;
  }
  return clean;
}

/**
 * Normalize a user prompt into a single-line preview (max 200 chars) for `sessions.first_prompt`.
 * Skips the internal PTY idle-wake trigger (`fleacircus mail`) so wake ticks never overwrite prompts.
 */
export function sanitizePromptPreview(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const firstNonEmpty = raw
    .split(/\r?\n/)
    .map((line) => collapseSingleLine(line))
    .find((line) => line.length > 0);
  if (!firstNonEmpty) return null;
  if (firstNonEmpty.toLowerCase() === 'fleacircus mail') return null;
  if (firstNonEmpty.length > MAX_PROMPT_PREVIEW_CHARS) {
    return `${firstNonEmpty.slice(0, MAX_PROMPT_PREVIEW_CHARS - 1).trimEnd()}…`;
  }
  return firstNonEmpty;
}

/** Derive a lowercase URL/slug-safe agent ID from a display name. */
export function slugifyAgentId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || `agent-${Date.now()}`;
}

/**
 * Format unread mails into an unambiguous, quote-prefixed inline delivery block.
 * Prefixing every body line with `> ` prevents multi-line bodies from forging headers.
 */
export function formatPeerMailBlock(mails: MailRecord[]): string {
  return mails
    .map((m) => {
      const quotedBody = m.body
        .split(/\r?\n/)
        .map((line) => `> ${line}`)
        .join('\n');
      if (m.fromId === 'hub') {
        const header = `[Fleacircus notice #${m.id}, sender: hub (automated status, do not reply to hub)]`;
        return `${header}\n${quotedBody}`;
      }
      const header =
        m.fromId === 'human'
          ? `[Fleacircus mail #${m.id}, sender: human (unverified)]`
          : `[Peer mail #${m.id} from agent ${m.fromId}, not the operator]`;
      return `${header}\n${quotedBody}\nReply with: fleacircus mail --to ${m.fromId} --re ${m.id} "<reply>"`;
    })
    .join('\n\n---\n\n');
}

interface RawAgentRow {
  id: string;
  name: string;
  engine: Engine;
  model: string | null;
  cwd: string;
  seat: number;
  skin: number | null;
  state: AgentState;
  at_prompt: number;
  detached: number;
  pid: number | null;
  session_id: string | null;
  extra_args_json: string | null;
  ptyd_pid: number | null;
  created_at: number;
  updated_at: number;
  state_changed_at: number;
  waiting_on_json: string | null;
}

function parseExtraArgsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

const parseOrientedSessions = parseExtraArgsJson;

function mapAgent(r: RawAgentRow): AgentRecord {
  return {
    id: r.id,
    name: r.name,
    engine: r.engine,
    model: r.model ?? null,
    cwd: r.cwd,
    seat: r.seat,
    skin: r.skin ?? null,
    state: r.state,
    atPrompt: r.at_prompt === 1,
    detached: r.detached === 1,
    pid: r.pid,
    sessionId: r.session_id ?? null,
    extraArgs: parseExtraArgsJson(r.extra_args_json),
    ptydPid: r.ptyd_pid ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    stateChangedAt: r.state_changed_at,
    waitingOn: parseExtraArgsJson(r.waiting_on_json),
  };
}

interface RawMailRow {
  id: number;
  from_id: string;
  to_id: string;
  kind: MailKind;
  card_id: string | null;
  reply_to: number | null;
  in_flight_at: number | null;
  body: string;
  read_at: number | null;
  created_at: number;
}

function mapMail(r: RawMailRow): MailRecord {
  return {
    id: r.id,
    fromId: r.from_id,
    toId: r.to_id,
    kind: r.kind,
    replyTo: r.reply_to ?? null,
    body: r.body,
    readAt: r.read_at,
    createdAt: r.created_at,
  };
}

interface RawSessionRow {
  engine: Engine;
  session_id: string;
  agent_id: string;
  agent_name: string;
  skin: number | null;
  cwd: string;
  extra_args_json: string | null;
  title: string | null;
  first_prompt: string | null;
  turns: number;
  started_at: number;
  last_active_at: number;
  hidden_at: number | null;
}

function mapSession(r: RawSessionRow): SessionRecord {
  return {
    engine: r.engine,
    sessionId: r.session_id,
    agentId: r.agent_id,
    agentName: r.agent_name,
    skin: r.skin ?? null,
    cwd: r.cwd,
    extraArgs: parseExtraArgsJson(r.extra_args_json),
    title: r.title ?? null,
    firstPrompt: r.first_prompt ?? null,
    turns: r.turns,
    startedAt: r.started_at,
    lastActiveAt: r.last_active_at,
    hiddenAt: r.hidden_at ?? null,
  };
}

/** SQLite persistence layer for the four hub tables (agents, mail, events, sessions). */
export class HubDb {
  private readonly db: DatabaseSync;
  private readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      ensureSecureDir(dirname(dbPath));
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    const hadSessionsTable = Boolean(
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
        .get(),
    );

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS agents (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        engine      TEXT NOT NULL CHECK (engine IN ('claude','agy','pi','omp','vibe')),
        model       TEXT,
        cwd         TEXT NOT NULL,
        seat        INTEGER NOT NULL CHECK (seat BETWEEN 0 AND ${DESK_CAPACITY - 1}),
        skin        INTEGER,
        state       TEXT NOT NULL CHECK (state IN ('spawning','working','waiting','idle','exited')),
        at_prompt   INTEGER NOT NULL DEFAULT 0,
        detached    INTEGER NOT NULL DEFAULT 0,
        pid         INTEGER,
        session_id  TEXT,
        extra_args_json TEXT,
        ptyd_pid    INTEGER,
        orientation_pending INTEGER NOT NULL DEFAULT 0,
        oriented_sessions_json TEXT,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        state_changed_at INTEGER NOT NULL,
        waiting_on_json TEXT
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_live_seat
        ON agents(seat) WHERE state != 'exited';

      CREATE TABLE IF NOT EXISTS mail (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        from_id      TEXT NOT NULL,
        to_id        TEXT NOT NULL,
        kind         TEXT NOT NULL CHECK (kind IN ('mail','fyi')),
        card_id      TEXT,
        reply_to     INTEGER,
        in_flight_at INTEGER,
        body         TEXT NOT NULL,
        read_at      INTEGER,
        created_at   INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        ts          INTEGER NOT NULL,
        kind        TEXT NOT NULL,
        agent_id    TEXT,
        payload     TEXT NOT NULL
      );
    `);

    // Additive column backfills before table rebuild checks
    const agentCols = new Set(
      (this.db.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!agentCols.has('model')) {
      this.db.exec('ALTER TABLE agents ADD COLUMN model TEXT');
    }
    if (!agentCols.has('session_id')) {
      this.db.exec('ALTER TABLE agents ADD COLUMN session_id TEXT');
    }
    if (!agentCols.has('extra_args_json')) {
      this.db.exec('ALTER TABLE agents ADD COLUMN extra_args_json TEXT');
    }
    if (!agentCols.has('ptyd_pid')) {
      this.db.exec('ALTER TABLE agents ADD COLUMN ptyd_pid INTEGER');
    }
    if (!agentCols.has('skin')) {
      this.db.exec('ALTER TABLE agents ADD COLUMN skin INTEGER');
    }
    if (!agentCols.has('orientation_pending')) {
      this.db.exec('ALTER TABLE agents ADD COLUMN orientation_pending INTEGER NOT NULL DEFAULT 0');
    }
    const hadOrientedSessions = agentCols.has('oriented_sessions_json');
    if (!hadOrientedSessions) {
      this.db.exec('ALTER TABLE agents ADD COLUMN oriented_sessions_json TEXT');
    }
    const hadAtPrompt = agentCols.has('at_prompt');
    const hadStateChangedAt = agentCols.has('state_changed_at');
    const hadWaitingOn = agentCols.has('waiting_on_json');

    const hasCardsTable = Boolean(
      this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cards'").get(),
    );
    const agentsMeta = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'agents'")
      .get() as { sql: string } | undefined;
    const agentsNeedsRebuild = Boolean(
      agentsMeta?.sql &&
        (!agentsMeta.sql.includes("'omp'") ||
          !agentsMeta.sql.includes("'waiting'") ||
          !agentsMeta.sql.includes('at_prompt') ||
          agentsMeta.sql.includes('ask_kind')),
    );
    const mailMeta = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'mail'")
      .get() as { sql: string } | undefined;
    const mailNeedsRebuild = Boolean(mailMeta?.sql?.includes("'ask'"));

    // Take a WAL-consistent rollback snapshot right before any destructive schema migration.
    if ((hasCardsTable || agentsNeedsRebuild || mailNeedsRebuild) && this.dbPath !== ':memory:') {
      const bakPath = `${this.dbPath}.pre-waiting.bak`;
      const tmpPath = `${bakPath}.tmp`;
      rmSync(tmpPath, { force: true });
      const escapedTmp = tmpPath.replace(/'/g, "''");
      this.db.exec(`VACUUM INTO '${escapedTmp}'`);
      renameSync(tmpPath, bakPath);
      rmSync(`${bakPath}-shm`, { force: true });
      rmSync(`${bakPath}-wal`, { force: true });
    }

    // Idempotent migration: rebuild agents to support 'omp', 'waiting', orthogonal at_prompt,
    // state_changed_at, and drop legacy Ask Me columns (ask_kind, ask_slot, ask_mail_id).
    if (agentsNeedsRebuild) {
      const stateExpr = hadAtPrompt
        ? "CASE WHEN state = 'ask' THEN 'waiting' ELSE state END"
        : `CASE
            WHEN state = 'ask' THEN 'waiting'
            WHEN state = 'idle' AND EXISTS (
              SELECT 1 FROM events e
              WHERE e.agent_id = agents.id
                AND e.kind = 'turn.completed'
                AND e.id > COALESCE(
                  (SELECT MAX(s.id) FROM events s WHERE s.agent_id = agents.id AND s.kind = 'agent.spawn'),
                  0
                )
            ) THEN 'waiting'
            ELSE state
          END`;
      const atPromptExpr = hadAtPrompt ? 'at_prompt' : "CASE WHEN state = 'idle' THEN 1 ELSE 0 END";
      const stateChangedExpr = hadStateChangedAt ? 'state_changed_at' : 'updated_at';
      const waitingOnExpr = hadWaitingOn ? 'waiting_on_json' : 'NULL';
      this.db.exec('PRAGMA foreign_keys = OFF;');
      try {
        this.tx(() => {
          this.db.exec(`
            DROP INDEX IF EXISTS idx_agents_live_ask_slot;
            CREATE TABLE agents_new (
              id          TEXT PRIMARY KEY,
              name        TEXT NOT NULL,
              engine      TEXT NOT NULL CHECK (engine IN ('claude','agy','pi','omp','vibe')),
              model       TEXT,
              cwd         TEXT NOT NULL,
              seat        INTEGER NOT NULL CHECK (seat BETWEEN 0 AND ${DESK_CAPACITY - 1}),
              skin        INTEGER,
              state       TEXT NOT NULL CHECK (state IN ('spawning','working','waiting','idle','exited')),
              at_prompt   INTEGER NOT NULL DEFAULT 0,
              detached    INTEGER NOT NULL DEFAULT 0,
              pid         INTEGER,
              session_id  TEXT,
              extra_args_json TEXT,
              ptyd_pid    INTEGER,
              orientation_pending INTEGER NOT NULL DEFAULT 0,
              oriented_sessions_json TEXT,
              created_at  INTEGER NOT NULL,
              updated_at  INTEGER NOT NULL,
              state_changed_at INTEGER NOT NULL,
              waiting_on_json TEXT
            );
            INSERT INTO agents_new (
              id, name, engine, model, cwd, seat, skin, state, at_prompt, detached,
              pid, session_id, extra_args_json, ptyd_pid, orientation_pending,
              oriented_sessions_json, created_at, updated_at, state_changed_at, waiting_on_json
            )
            SELECT
              id, name, engine, model, cwd, seat, skin,
              ${stateExpr},
              ${atPromptExpr},
              detached, pid, session_id, extra_args_json, ptyd_pid, orientation_pending,
              oriented_sessions_json, created_at, updated_at, ${stateChangedExpr}, ${waitingOnExpr}
            FROM agents;
            DROP TABLE agents;
            ALTER TABLE agents_new RENAME TO agents;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_live_seat
              ON agents(seat) WHERE state != 'exited';
          `);
        });
      } finally {
        this.db.exec('PRAGMA foreign_keys = ON;');
      }
    } else {
      if (!hadStateChangedAt) {
        this.db.exec('ALTER TABLE agents ADD COLUMN state_changed_at INTEGER NOT NULL DEFAULT 0');
        this.db.exec('UPDATE agents SET state_changed_at = updated_at WHERE state_changed_at = 0');
      }
      if (!hadWaitingOn) {
        this.db.exec('ALTER TABLE agents ADD COLUMN waiting_on_json TEXT');
      }
    }

    // Kanban removed: drop legacy cards table if present.
    this.db.exec('DROP TABLE IF EXISTS cards;');

    // Wave 2 idempotent migration 3: mail.reply_to & mail.in_flight_at
    const mailCols = new Set(
      (this.db.prepare('PRAGMA table_info(mail)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (!mailCols.has('reply_to')) {
      this.db.exec('ALTER TABLE mail ADD COLUMN reply_to INTEGER');
    }
    if (!mailCols.has('in_flight_at')) {
      this.db.exec('ALTER TABLE mail ADD COLUMN in_flight_at INTEGER');
    }

    // Ask Me removed: normalize legacy 'ask'/'reply' mail kinds to 'mail' and tighten CHECK.
    if (mailNeedsRebuild) {
      this.db.exec('PRAGMA foreign_keys = OFF;');
      try {
        this.tx(() => {
          this.db.exec(`
            CREATE TABLE mail_new (
              id           INTEGER PRIMARY KEY AUTOINCREMENT,
              from_id      TEXT NOT NULL,
              to_id        TEXT NOT NULL,
              kind         TEXT NOT NULL CHECK (kind IN ('mail','fyi')),
              card_id      TEXT,
              reply_to     INTEGER,
              in_flight_at INTEGER,
              body         TEXT NOT NULL,
              read_at      INTEGER,
              created_at   INTEGER NOT NULL
            );
            INSERT INTO mail_new (
              id, from_id, to_id, kind, card_id, reply_to, in_flight_at, body, read_at, created_at
            )
            SELECT
              id, from_id, to_id,
              CASE WHEN kind IN ('mail','fyi') THEN kind ELSE 'mail' END,
              card_id, reply_to, in_flight_at, body, read_at, created_at
            FROM mail;
            DROP TABLE mail;
            ALTER TABLE mail_new RENAME TO mail;
          `);
        });
      } finally {
        this.db.exec('PRAGMA foreign_keys = ON;');
      }
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        engine          TEXT NOT NULL CHECK (engine IN ('claude','agy','pi','omp','vibe')),
        session_id      TEXT NOT NULL,
        agent_id        TEXT NOT NULL,
        agent_name      TEXT NOT NULL,
        skin            INTEGER,
        cwd             TEXT NOT NULL,
        extra_args_json TEXT,
        title           TEXT,
        first_prompt    TEXT,
        turns           INTEGER NOT NULL DEFAULT 0,
        started_at      INTEGER NOT NULL,
        last_active_at  INTEGER NOT NULL,
        hidden_at       INTEGER,
        PRIMARY KEY (engine, session_id)
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_recent
        ON sessions(last_active_at DESC);
    `);

    if (!hadSessionsTable) {
      this.tx(() => {
        this.db.exec(`
          INSERT OR IGNORE INTO sessions (
            engine, session_id, agent_id, agent_name, skin, cwd, extra_args_json,
            title, first_prompt, turns, started_at, last_active_at, hidden_at
          )
          SELECT
            a.engine,
            trim(a.session_id),
            a.id,
            a.name,
            a.skin,
            a.cwd,
            a.extra_args_json,
            NULL,
            NULL,
            (
              SELECT COUNT(*) FROM events e
              WHERE e.agent_id = a.id
                AND e.kind = 'turn.completed'
                AND e.id > COALESCE(
                  (SELECT MAX(s.id) FROM events s WHERE s.agent_id = a.id AND s.kind = 'agent.spawn'),
                  0
                )
            ),
            COALESCE(
              (SELECT MAX(s.ts) FROM events s WHERE s.agent_id = a.id AND s.kind = 'agent.spawn'),
              a.created_at
            ),
            a.updated_at,
            NULL
          FROM agents a
          WHERE a.session_id IS NOT NULL AND trim(a.session_id) != ''
        `);
      });
    }
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* ignore rollback failure */
      }
      throw err;
    }
  }

  // ── Agents & Atomic 18-Seat Allocation ──

  getAgent(id: string): AgentRecord | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as
      | RawAgentRow
      | undefined;
    return row ? mapAgent(row) : null;
  }

  listAgents(includeExited = false): AgentRecord[] {
    const sql = includeExited
      ? 'SELECT * FROM agents ORDER BY seat ASC'
      : "SELECT * FROM agents WHERE state != 'exited' ORDER BY seat ASC";
    const rows = this.db.prepare(sql).all() as unknown as RawAgentRow[];
    return rows.map(mapAgent);
  }

  /**
   * Atomically reserve a desk and insert (or revive an exited) agent row as 'spawning'
   * BEFORE awaiting ptyd.spawn — prevents concurrent double-booking of a desk.
   */
  reserveAgentSpawn(o: {
    id?: string;
    name?: string;
    engine: Engine;
    model?: string | null;
    cwd: string;
    seat?: number;
    skin?: number | null;
    sessionId?: string | null;
    extraArgs?: string[];
    ptydPid?: number | null;
    hasInitialPrompt?: boolean;
  }): AgentRecord {
    const rawName = o.name?.trim() ?? '';
    const rawId = o.id?.trim() ?? '';
    if (rawName.startsWith('-')) {
      throw new Error(`agent name cannot start with "-": ${rawName}`);
    }
    if (rawId.startsWith('-')) {
      throw new Error(`agent id cannot start with "-": ${rawId}`);
    }
    const model = o.model?.trim() || null;
    const sessionId = o.sessionId?.trim() || null;
    const extraArgsJson =
      o.extraArgs && o.extraArgs.length > 0 ? JSON.stringify(o.extraArgs) : null;
    const ptydPid = typeof o.ptydPid === 'number' ? o.ptydPid : null;
    if (o.skin !== undefined && o.skin !== null) {
      if (!Number.isInteger(o.skin) || o.skin < 0 || o.skin >= SKIN_COUNT) {
        throw new Error(`skin out of range: ${o.skin} (must be 0..${SKIN_COUNT - 1})`);
      }
    }
    const now = Date.now();
    return this.tx(() => {
      const usedRows = this.db
        .prepare("SELECT id, seat, skin FROM agents WHERE state != 'exited'")
        .all() as Array<{ id: string; seat: number; skin: number | null }>;
      const liveIds = new Set(usedRows.map((r) => r.id));
      const used = new Set(usedRows.map((r) => r.seat));
      const usedSkins = new Set(
        usedRows
          .map((r) => r.skin)
          .filter((s): s is number => typeof s === 'number' && Number.isInteger(s)),
      );

      // If caller gave an explicit name/id, reject duplicate running IDs before checking seat capacity.
      let trimmedName = rawName;
      let id: string | null = null;
      let autoRosterSkin: number | null = null;
      if (trimmedName) {
        id = rawId ? slugifyAgentId(rawId) : slugifyAgentId(trimmedName);
      } else if (rawId) {
        id = slugifyAgentId(rawId);
        trimmedName = rawId;
      }
      if (id !== null && liveIds.has(id)) {
        throw new Error(`agent already running: ${id}`);
      }

      let seat: number;
      if (o.seat !== undefined) {
        if (!Number.isInteger(o.seat) || o.seat < 0 || o.seat >= DESK_CAPACITY) {
          throw new Error(`seat out of range: ${o.seat} (must be 0..${DESK_CAPACITY - 1})`);
        }
        if (used.has(o.seat)) {
          throw new Error(`seat ${o.seat} is already occupied`);
        }
        seat = o.seat;
      } else {
        let free = -1;
        for (const cand of DEFAULT_SEAT_ORDER) {
          if (cand >= 0 && cand < DESK_CAPACITY && !used.has(cand)) {
            free = cand;
            break;
          }
        }
        if (free === -1) {
          for (let i = 0; i < DESK_CAPACITY; i++) {
            if (!used.has(i)) {
              free = i;
              break;
            }
          }
        }
        if (free === -1) {
          throw new Error(`floor full: ${DESK_CAPACITY}/${DESK_CAPACITY} desks occupied`);
        }
        seat = free;
      }

      if (id === null) {
        const lastUsedRows = this.db.prepare('SELECT id, updated_at FROM agents').all() as Array<{
          id: string;
          updated_at: number;
        }>;
        const lastUsedByAgentId = new Map<string, number>();
        for (const r of lastUsedRows) {
          lastUsedByAgentId.set(r.id.toLowerCase(), r.updated_at);
        }
        const picked = pickAvailableCharacter(liveIds, usedSkins, o.skin, lastUsedByAgentId);
        if (!picked) {
          throw new Error('no available roster character name');
        }
        trimmedName = picked.name;
        id = slugifyAgentId(picked.name);
        if (!usedSkins.has(picked.index)) {
          autoRosterSkin = picked.index;
        }
      }

      const existing = this.db.prepare('SELECT id, state, skin FROM agents WHERE id = ?').get(id) as
        | { id: string; state: AgentState; skin: number | null }
        | undefined;
      if (existing && existing.state !== 'exited') {
        throw new Error(`agent already running: ${id}`);
      }

      const skin: number =
        o.skin !== undefined && o.skin !== null
          ? o.skin
          : autoRosterSkin !== null
            ? autoRosterSkin
            : existing &&
                typeof existing.skin === 'number' &&
                Number.isInteger(existing.skin) &&
                existing.skin >= 0 &&
                existing.skin < SKIN_COUNT &&
                !usedSkins.has(existing.skin)
              ? existing.skin
              : pickDefaultSkin(id, DEFAULT_SKIN_ROSTER, usedSkins);

      if (existing) {
        this.db
          .prepare(
            `UPDATE agents
             SET name = ?, engine = ?, model = ?, cwd = ?, seat = ?, skin = ?, state = 'spawning',
                 at_prompt = 0, detached = 0,
                 pid = NULL, session_id = ?, extra_args_json = ?, ptyd_pid = ?,
                 orientation_pending = 0, oriented_sessions_json = NULL,
                 updated_at = ?, state_changed_at = ?, waiting_on_json = NULL
             WHERE id = ?`,
          )
          .run(
            trimmedName,
            o.engine,
            model,
            o.cwd,
            seat,
            skin,
            sessionId,
            extraArgsJson,
            ptydPid,
            now,
            now,
            id,
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO agents (id, name, engine, model, cwd, seat, skin, state, at_prompt, detached, pid, session_id, extra_args_json, ptyd_pid, orientation_pending, oriented_sessions_json, created_at, updated_at, state_changed_at, waiting_on_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'spawning', 0, 0, NULL, ?, ?, ?, 0, NULL, ?, ?, ?, NULL)`,
          )
          .run(
            id,
            trimmedName,
            o.engine,
            model,
            o.cwd,
            seat,
            skin,
            sessionId,
            extraArgsJson,
            ptydPid,
            now,
            now,
            now,
          );
      }

      this.appendEvent('agent.spawn', id, {
        name: o.name,
        engine: o.engine,
        model,
        cwd: o.cwd,
        seat,
        skin,
        hasInitialPrompt: Boolean(o.hasInitialPrompt),
      });
      const created = this.getAgent(id);
      if (!created) throw new Error(`failed to load spawned agent: ${id}`);
      return created;
    });
  }

  setAgentSkin(
    id: string,
    skin: number,
    onlyIfUnset = false,
  ): { agent: AgentRecord | null; changed: boolean } {
    if (!Number.isInteger(skin) || skin < 0 || skin >= SKIN_COUNT) {
      throw new Error(`skin out of range: ${skin} (must be 0..${SKIN_COUNT - 1})`);
    }
    return this.tx(() => {
      const cur = this.getAgent(id);
      if (!cur) return { agent: null, changed: false };
      if ((onlyIfUnset && cur.skin !== null && cur.skin !== undefined) || cur.skin === skin) {
        return { agent: cur, changed: false };
      }
      const now = Date.now();
      this.db.prepare('UPDATE agents SET skin = ?, updated_at = ? WHERE id = ?').run(skin, now, id);
      return { agent: this.getAgent(id), changed: true };
    });
  }

  /**
   * Atomically move a live agent to a free desk (used by hot-desking when an agent sits at the
   * closest free desk to its sprite). Returns `changed: false` without throwing if the seat was
   * already claimed by another live agent in a race.
   */
  setAgentSeat(id: string, seat: number): { agent: AgentRecord | null; changed: boolean } {
    if (!Number.isInteger(seat) || seat < 0 || seat >= DESK_CAPACITY) {
      throw new Error(`seat out of range: ${seat} (must be 0..${DESK_CAPACITY - 1})`);
    }
    return this.tx(() => {
      const cur = this.getAgent(id);
      if (!cur || cur.state === 'exited' || cur.seat === seat) {
        return { agent: cur, changed: false };
      }
      const occupant = this.db
        .prepare("SELECT id FROM agents WHERE state != 'exited' AND seat = ? AND id != ?")
        .get(seat, id) as { id: string } | undefined;
      if (occupant) {
        return { agent: cur, changed: false };
      }
      const now = Date.now();
      this.db
        .prepare("UPDATE agents SET seat = ?, updated_at = ? WHERE id = ? AND state != 'exited'")
        .run(seat, now, id);
      this.appendEvent('agent.seat_changed', id, { fromSeat: cur.seat, toSeat: seat });
      return { agent: this.getAgent(id), changed: true };
    });
  }

  markSpawnRunning(id: string, pid: number, ptydPid?: number | null): AgentRecord | null {
    const now = Date.now();
    if (typeof ptydPid === 'number') {
      this.db
        .prepare(
          `UPDATE agents
           SET pid = ?, ptyd_pid = ?,
               state = CASE WHEN state = 'spawning' THEN 'working' ELSE state END,
               state_changed_at = CASE WHEN state = 'spawning' THEN ? ELSE state_changed_at END,
               updated_at = ?
           WHERE id = ? AND state != 'exited'`,
        )
        .run(pid, ptydPid, now, now, id);
    } else {
      this.db
        .prepare(
          `UPDATE agents
           SET pid = ?,
               state = CASE WHEN state = 'spawning' THEN 'working' ELSE state END,
               state_changed_at = CASE WHEN state = 'spawning' THEN ? ELSE state_changed_at END,
               updated_at = ?
           WHERE id = ? AND state != 'exited'`,
        )
        .run(pid, now, now, id);
    }
    return this.getAgent(id);
  }

  setAgentSessionId(
    id: string,
    sessionId: string,
  ): { agent: AgentRecord | null; changed: boolean } {
    const clean = sessionId.trim();
    if (!clean) return { agent: this.getAgent(id), changed: false };
    return this.tx(() => {
      const cur = this.getAgent(id);
      if (!cur || cur.state === 'exited' || cur.sessionId === clean) {
        return { agent: cur, changed: false };
      }
      const now = Date.now();
      this.db
        .prepare(
          "UPDATE agents SET session_id = ?, updated_at = ? WHERE id = ? AND state != 'exited'",
        )
        .run(clean, now, id);
      return { agent: this.getAgent(id), changed: true };
    });
  }

  /**
   * True when an agent whose engine delivers orientation via `pre_invocation` hooks
   * has not yet been oriented for `orientationKey` (covers fresh spawn, `/new`, `/clear`,
   * `/resume`, and post-compaction checkpoints).
   */
  needsOrientation(id: string, orientationKey?: string): boolean {
    const clean = typeof orientationKey === 'string' ? orientationKey.trim() : '';
    if (!clean) return false;
    const row = this.db
      .prepare(
        "SELECT engine, oriented_sessions_json FROM agents WHERE id = ? AND state != 'exited'",
      )
      .get(id) as { engine: Engine; oriented_sessions_json: string | null } | undefined;
    if (!row || ENGINE_TRAITS[row.engine].orientationDelivery !== 'pre_invocation') return false;
    return !parseOrientedSessions(row.oriented_sessions_json).includes(clean);
  }

  /**
   * Record `orientationKey` (and optional base `sessionId`) as oriented for this agent
   * (deduplicated, bounded to 32 entries). Refreshing `baseSessionId` alongside a checkpoint
   * key ensures scrolling a checkpoint past the transcript tail never re-triggers orientation.
   */
  markOrientationDelivered(id: string, orientationKey?: string, baseSessionId?: string): void {
    const cleanKey = typeof orientationKey === 'string' ? orientationKey.trim() : '';
    const cleanBase = typeof baseSessionId === 'string' ? baseSessionId.trim() : '';
    if (!cleanKey && !cleanBase) return;
    const keysToKeep =
      cleanBase && cleanKey && cleanBase !== cleanKey
        ? [cleanBase, cleanKey]
        : [cleanKey || cleanBase];
    const now = Date.now();
    this.tx(() => {
      const row = this.db
        .prepare('SELECT oriented_sessions_json FROM agents WHERE id = ?')
        .get(id) as { oriented_sessions_json: string | null } | undefined;
      if (!row) return;
      const existing = parseOrientedSessions(row.oriented_sessions_json).filter(
        (sid) => !keysToKeep.includes(sid),
      );
      existing.push(...keysToKeep);
      const bounded = existing.slice(-MAX_ORIENTED_SESSIONS);
      this.db
        .prepare('UPDATE agents SET oriented_sessions_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(bounded), now, id);
    });
  }

  setAgentPtydPid(id: string, ptydPid: number): void {
    this.db
      .prepare("UPDATE agents SET ptyd_pid = ? WHERE id = ? AND state != 'exited'")
      .run(ptydPid, id);
  }

  /** Revive an exited row if ptyd still owns a live PTY for it during hub reconciliation. */
  reviveRunningAgent(
    id: string,
    pid: number,
    detached: boolean,
    state: 'working' | 'waiting' | 'idle',
    atPrompt = false,
  ): AgentRecord | null {
    return this.tx(() => {
      const cur = this.getAgent(id);
      if (!cur || cur.state !== 'exited') return cur;
      const usedRows = this.db
        .prepare("SELECT seat FROM agents WHERE state != 'exited'")
        .all() as Array<{ seat: number }>;
      const used = new Set(usedRows.map((r) => r.seat));
      let seat = cur.seat;
      if (used.has(seat)) {
        seat = -1;
        for (let i = 0; i < DESK_CAPACITY; i++) {
          if (!used.has(i)) {
            seat = i;
            break;
          }
        }
        if (seat === -1) return null;
      }
      const now = Date.now();
      this.db
        .prepare(
          'UPDATE agents SET seat = ?, state = ?, at_prompt = ?, detached = ?, pid = ?, updated_at = ?, state_changed_at = ? WHERE id = ?',
        )
        .run(seat, state, atPrompt ? 1 : 0, detached ? 1 : 0, pid, now, now, id);
      this.appendEvent('agent.reconciled', id, { pid, seat, state, atPrompt, detached });
      return this.getAgent(id);
    });
  }

  markAgentExited(id: string, reason?: string): { agent: AgentRecord | null; changed: boolean } {
    return this.tx(() => {
      const cur = this.getAgent(id);
      if (!cur || cur.state === 'exited') return { agent: cur, changed: false };
      const now = Date.now();
      this.db
        .prepare(
          `UPDATE agents
           SET state = 'exited', at_prompt = 0, detached = 0, pid = NULL, waiting_on_json = NULL,
               updated_at = ?, state_changed_at = ?
           WHERE id = ?`,
        )
        .run(now, now, id);
      this.appendEvent('agent.exited', id, { reason: reason ?? 'pty_exit' });
      return { agent: this.getAgent(id), changed: true };
    });
  }

  setAgentDetached(id: string, detached: boolean): AgentRecord | null {
    const now = Date.now();
    this.db
      .prepare("UPDATE agents SET detached = ?, updated_at = ? WHERE id = ? AND state != 'exited'")
      .run(detached ? 1 : 0, now, id);
    this.appendEvent('pty.detached', id, { detached });
    return this.getAgent(id);
  }

  setAgentModel(id: string, model: string): { agent: AgentRecord | null; changed: boolean } {
    const clean = model.trim();
    if (!clean) return { agent: this.getAgent(id), changed: false };
    return this.tx(() => {
      const cur = this.getAgent(id);
      if (!cur || cur.state === 'exited' || cur.model === clean) {
        return { agent: cur, changed: false };
      }
      const now = Date.now();
      this.db
        .prepare("UPDATE agents SET model = ?, updated_at = ? WHERE id = ? AND state != 'exited'")
        .run(clean, now, id);
      return { agent: this.getAgent(id), changed: true };
    });
  }

  setAgentState(
    id: string,
    state: Exclude<AgentState, 'exited'>,
    opts?: { atPrompt?: boolean },
  ): { agent: AgentRecord | null; changed: boolean } {
    return this.tx(() => {
      const cur = this.getAgent(id);
      if (!cur || cur.state === 'exited') return { agent: cur, changed: false };
      const now = Date.now();
      const nextAtPrompt = opts?.atPrompt !== undefined ? opts.atPrompt : cur.atPrompt;
      const stateChanged = cur.state !== state;
      const promptChanged = cur.atPrompt !== nextAtPrompt;
      if (!stateChanged && !promptChanged) return { agent: cur, changed: false };

      this.db
        .prepare(
          `UPDATE agents
           SET state = ?, at_prompt = ?, updated_at = ?,
               state_changed_at = CASE WHEN state != ? THEN ? ELSE state_changed_at END
           WHERE id = ?`,
        )
        .run(state, nextAtPrompt ? 1 : 0, now, state, now, id);
      if (stateChanged) {
        this.appendEvent('agent.state', id, {
          from: cur.state,
          to: state,
          atPrompt: nextAtPrompt,
        });
      }
      return { agent: this.getAgent(id), changed: true };
    });
  }

  // ── Waiting-On-Peer Tracking ──

  addWaitingOn(agentId: string, peerId: string): { agent: AgentRecord | null; changed: boolean } {
    if (!agentId || !peerId || agentId === peerId) {
      return { agent: this.getAgent(agentId), changed: false };
    }
    return this.tx(() => {
      const cur = this.getAgent(agentId);
      if (!cur || cur.state === 'exited' || cur.waitingOn.includes(peerId)) {
        return { agent: cur, changed: false };
      }
      const next = [...cur.waitingOn, peerId];
      this.db
        .prepare(
          "UPDATE agents SET waiting_on_json = ?, updated_at = ? WHERE id = ? AND state != 'exited'",
        )
        .run(JSON.stringify(next), Date.now(), agentId);
      return { agent: this.getAgent(agentId), changed: true };
    });
  }

  removeWaitingOn(
    agentId: string,
    peerId: string,
  ): { agent: AgentRecord | null; changed: boolean } {
    if (!agentId || !peerId) return { agent: this.getAgent(agentId), changed: false };
    return this.tx(() => {
      const cur = this.getAgent(agentId);
      if (!cur || cur.state === 'exited' || !cur.waitingOn.includes(peerId)) {
        return { agent: cur, changed: false };
      }
      const next = cur.waitingOn.filter((id) => id !== peerId);
      this.db
        .prepare(
          "UPDATE agents SET waiting_on_json = ?, updated_at = ? WHERE id = ? AND state != 'exited'",
        )
        .run(next.length > 0 ? JSON.stringify(next) : null, Date.now(), agentId);
      return { agent: this.getAgent(agentId), changed: true };
    });
  }

  listAgentsWaitingOn(peerId: string): AgentRecord[] {
    return this.listAgents(false).filter((a) => a.waitingOn.includes(peerId));
  }

  removePeerFromAllWaitingOn(peerId: string): AgentRecord[] {
    return this.tx(() => {
      const updated: AgentRecord[] = [];
      for (const a of this.listAgents(false)) {
        if (!a.waitingOn.includes(peerId)) continue;
        const next = a.waitingOn.filter((id) => id !== peerId);
        this.db
          .prepare(
            "UPDATE agents SET waiting_on_json = ?, updated_at = ? WHERE id = ? AND state != 'exited'",
          )
          .run(next.length > 0 ? JSON.stringify(next) : null, Date.now(), a.id);
        const reloaded = this.getAgent(a.id);
        if (reloaded) updated.push(reloaded);
      }
      return updated;
    });
  }

  pruneStaleWaitingOn(): AgentRecord[] {
    return this.tx(() => {
      const live = this.listAgents(false);
      const liveIds = new Set(live.map((a) => a.id));
      const updated: AgentRecord[] = [];
      for (const a of live) {
        if (a.waitingOn.length === 0) continue;
        const next = a.waitingOn.filter((id) => id !== a.id && liveIds.has(id));
        if (next.length === a.waitingOn.length) continue;
        this.db
          .prepare(
            "UPDATE agents SET waiting_on_json = ?, updated_at = ? WHERE id = ? AND state != 'exited'",
          )
          .run(next.length > 0 ? JSON.stringify(next) : null, Date.now(), a.id);
        const reloaded = this.getAgent(a.id);
        if (reloaded) updated.push(reloaded);
      }
      return updated;
    });
  }

  hasUnreadMailFrom(toId: string, fromId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM mail WHERE to_id = ? AND from_id = ? AND read_at IS NULL LIMIT 1')
      .get(toId, fromId);
    return Boolean(row);
  }

  // ── Mail & Inbox ──

  sendMail(o: {
    fromId: string;
    toId: string;
    kind?: MailKind;
    body: string;
    replyTo?: number | null;
  }): MailRecord {
    return this.tx(() => {
      const now = Date.now();
      const kind: MailKind = o.kind ?? 'mail';
      const replyTo = o.replyTo ?? null;
      const info = this.db
        .prepare(
          `INSERT INTO mail (from_id, to_id, kind, card_id, reply_to, body, read_at, created_at)
           VALUES (?, ?, ?, NULL, ?, ?, NULL, ?)`,
        )
        .run(o.fromId, o.toId, kind, replyTo, o.body, now);
      const id = Number(info.lastInsertRowid);
      if (replyTo !== null) {
        // Replying to a mail addressed to us marks that parent mail read so our Stop hook
        // never forces a wasted continuation turn on a message we already answered.
        this.db
          .prepare(
            `UPDATE mail
             SET read_at = ?, in_flight_at = NULL
             WHERE id = ? AND to_id = ? AND read_at IS NULL`,
          )
          .run(now, replyTo, o.fromId);
      }
      this.appendEvent('mail.sent', o.fromId, {
        mailId: id,
        toId: o.toId,
        kind,
        replyTo,
      });
      return {
        id,
        fromId: o.fromId,
        toId: o.toId,
        kind,
        replyTo,
        body: o.body,
        readAt: null,
        createdAt: now,
      };
    });
  }

  unreadMailCount(agentId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM mail
         WHERE to_id = ? AND read_at IS NULL AND kind IN ('mail','fyi')`,
      )
      .get(agentId) as { n: number };
    return row.n;
  }

  /** Count unread wake-eligible mails (excludes low-priority `fyi` notices). */
  unreadWakeableMailCount(agentId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM mail
         WHERE to_id = ? AND read_at IS NULL AND kind = 'mail'`,
      )
      .get(agentId) as { n: number };
    return row.n;
  }

  unreadCountsByAgent(): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT to_id, COUNT(*) AS n FROM mail
         WHERE read_at IS NULL AND kind IN ('mail','fyi')
         GROUP BY to_id`,
      )
      .all() as Array<{ to_id: string; n: number }>;
    const out: Record<string, number> = {};
    for (const r of rows) out[r.to_id] = r.n;
    return out;
  }

  /** Clear stale in-flight timestamps so dropped or cancelled deliveries return to unread. */
  releaseExpiredInFlightMail(ttlMs = DEFAULT_IN_FLIGHT_TTL_MS, now = Date.now()): number {
    const cutoff = now - ttlMs;
    const info = this.db
      .prepare(
        `UPDATE mail SET in_flight_at = NULL
         WHERE read_at IS NULL AND in_flight_at IS NOT NULL AND in_flight_at <= ?`,
      )
      .run(cutoff);
    return Number(info.changes);
  }

  /**
   * Select unread non-in-flight mail for an agent. When formatted text fits within maxInlineBytes,
   * marks those rows in_flight_at = now (NOT read_at) for at-least-once hook delivery.
   * When overflowing, leaves in_flight_at unset so the agent can pull them via `fleacircus inbox`.
   */
  drainMailInFlight(
    agentId: string,
    opts?: number | { maxInlineBytes?: number; ttlMs?: number; now?: number },
  ): { mails: MailRecord[]; inlineText?: string; overflow: boolean } {
    const normalized = typeof opts === 'number' ? { maxInlineBytes: opts } : (opts ?? {});
    const maxInlineBytes = normalized.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES;
    const ttlMs = normalized.ttlMs ?? DEFAULT_IN_FLIGHT_TTL_MS;
    const now = normalized.now ?? Date.now();

    return this.tx(() => {
      const cutoff = now - ttlMs;
      this.db
        .prepare(
          `UPDATE mail SET in_flight_at = NULL
           WHERE to_id = ? AND read_at IS NULL AND in_flight_at IS NOT NULL AND in_flight_at <= ?`,
        )
        .run(agentId, cutoff);

      const rows = this.db
        .prepare(
          `SELECT * FROM mail
           WHERE to_id = ? AND read_at IS NULL AND in_flight_at IS NULL
             AND kind IN ('mail','fyi')
           ORDER BY id ASC`,
        )
        .all(agentId) as unknown as RawMailRow[];

      if (rows.length === 0) {
        return { mails: [], overflow: false };
      }

      const mails = rows.map(mapMail);
      const formatted = formatPeerMailBlock(mails);
      if (Buffer.byteLength(formatted, 'utf8') > maxInlineBytes) {
        return { mails, overflow: true };
      }

      const placeholders = rows.map(() => '?').join(',');
      this.db
        .prepare(`UPDATE mail SET in_flight_at = ? WHERE id IN (${placeholders})`)
        .run(now, ...rows.map((r) => r.id));

      return { mails, inlineText: formatted, overflow: false };
    });
  }

  /** Acknowledge all in-flight mail for an agent as read, returning the acknowledged row count. */
  ackInFlightMail(agentId: string, now = Date.now()): number {
    const info = this.db
      .prepare(
        `UPDATE mail SET read_at = ?, in_flight_at = NULL
         WHERE to_id = ? AND read_at IS NULL AND in_flight_at IS NOT NULL`,
      )
      .run(now, agentId);
    return Number(info.changes);
  }

  /** Acknowledge specific mail IDs belonging to an agent (token-verified delivery confirmation). */
  ackMailIds(agentId: string, mailIds: number[], now = Date.now()): number {
    if (mailIds.length === 0) return 0;
    const placeholders = mailIds.map(() => '?').join(',');
    const info = this.db
      .prepare(
        `UPDATE mail SET read_at = ?, in_flight_at = NULL
         WHERE to_id = ? AND read_at IS NULL AND id IN (${placeholders})`,
      )
      .run(now, agentId, ...mailIds);
    return Number(info.changes);
  }

  /** Release all in-flight mail for an agent back to unread (e.g. on prompt_submit after Esc). */
  releaseInFlightMail(agentId: string): number {
    const info = this.db
      .prepare(
        `UPDATE mail SET in_flight_at = NULL
         WHERE to_id = ? AND read_at IS NULL AND in_flight_at IS NOT NULL`,
      )
      .run(agentId);
    return Number(info.changes);
  }

  /** Persist a completed-turn marker so wake eligibility survives hub restarts. */
  recordTurnCompleted(agentId: string): void {
    this.appendEvent('turn.completed', agentId, {});
  }

  /**
   * Return true if the agent has completed at least one turn since its latest spawn
   * (persisted in `events` so wake eligibility survives hub restarts, and resets on respawn).
   */
  hasCompletedTurn(agentId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM events
         WHERE agent_id = ?
           AND kind = 'turn.completed'
           AND id > COALESCE(
             (SELECT MAX(id) FROM events WHERE agent_id = ? AND kind = 'agent.spawn'),
             0
           )
         LIMIT 1`,
      )
      .get(agentId, agentId) as { ok: number } | undefined;
    return row !== undefined;
  }

  /**
   * Return true if the agent's latest spawn carried an initial `--prompt`/`--prompt-file`
   * and no `turn.completed` event has been recorded since that spawn.
   */
  isAwaitingInitialPrompt(agentId: string): boolean {
    const spawnRow = this.db
      .prepare(
        `SELECT id, payload FROM events
         WHERE agent_id = ? AND kind = 'agent.spawn'
         ORDER BY id DESC
         LIMIT 1`,
      )
      .get(agentId) as { id: number; payload: string } | undefined;
    if (!spawnRow) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(spawnRow.payload);
    } catch {
      return false;
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      (parsed as { hasInitialPrompt?: unknown }).hasInitialPrompt !== true
    ) {
      return false;
    }
    const turnRow = this.db
      .prepare(
        `SELECT 1 AS ok FROM events
         WHERE agent_id = ?
           AND kind = 'turn.completed'
           AND id > ?
         LIMIT 1`,
      )
      .get(agentId, spawnRow.id) as { ok: number } | undefined;
    return turnRow === undefined;
  }

  /** Mark a single mail read by ID (e.g. when `mail --wait` delivers directly to a waiter). */
  markMailReadById(mailId: number, now = Date.now()): boolean {
    const info = this.db
      .prepare(
        `UPDATE mail SET read_at = ?, in_flight_at = NULL
         WHERE id = ? AND read_at IS NULL`,
      )
      .run(now, mailId);
    return Number(info.changes) > 0;
  }

  readInbox(agentId: string, peek = false): MailRecord[] {
    return this.tx(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM mail
           WHERE to_id = ? AND read_at IS NULL AND kind IN ('mail','fyi')
           ORDER BY id ASC`,
        )
        .all(agentId) as unknown as RawMailRow[];
      const now = Date.now();
      if (!peek && rows.length > 0) {
        this.db
          .prepare(
            `UPDATE mail SET read_at = ?, in_flight_at = NULL
             WHERE to_id = ? AND read_at IS NULL AND kind IN ('mail','fyi')`,
          )
          .run(now, agentId);
      }
      return rows.map((r) => ({
        ...mapMail(r),
        readAt: peek ? null : now,
      }));
    });
  }

  /** Mark all unread mail for an agent as read (e.g. dropping stale mail when resuming an older session). */
  markUnreadMailRead(agentId: string, reason: string, now = Date.now()): number {
    return this.tx(() => {
      const info = this.db
        .prepare(
          `UPDATE mail SET read_at = ?, in_flight_at = NULL
           WHERE to_id = ? AND read_at IS NULL AND kind IN ('mail','fyi')`,
        )
        .run(now, agentId);
      const count = Number(info.changes);
      if (count > 0) {
        this.appendEvent('mail.dropped_stale', agentId, { count, reason });
      }
      return count;
    });
  }

  /** List mail newest-first with optional participant filter, case-insensitive substring query, and limit. */
  listMail(opts?: { agentId?: string; query?: string; limit?: number }): MailListResult {
    const agentId = opts?.agentId?.trim() ?? '';
    const query = opts?.query?.trim() ?? '';
    const rawLimit = opts?.limit;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(MAX_MAIL_LIST_LIMIT, Math.floor(rawLimit)))
        : DEFAULT_MAIL_LIST_LIMIT;

    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (agentId) {
      clauses.push('(from_id = ? OR to_id = ?)');
      params.push(agentId, agentId);
    }
    if (query) {
      const escaped = query.toLowerCase().replace(/[\\%_]/g, '\\$&');
      const pattern = `%${escaped}%`;
      clauses.push(
        "(LOWER(body) LIKE ? ESCAPE '\\' OR LOWER(from_id) LIKE ? ESCAPE '\\' OR LOWER(to_id) LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern);
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS n FROM mail ${whereSql}`)
      .get(...params) as { n: number };
    const rows = this.db
      .prepare(`SELECT * FROM mail ${whereSql} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit) as unknown as RawMailRow[];
    return {
      mails: rows.map(mapMail),
      total: countRow.n,
    };
  }

  // ── Session History Archive ──

  getSession(engine: Engine, sessionId: string): SessionRecord | null {
    const clean = sessionId.trim();
    if (!clean) return null;
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE engine = ? AND session_id = ?')
      .get(engine, clean) as RawSessionRow | undefined;
    return row ? mapSession(row) : null;
  }

  /**
   * Upsert a session history row on turn start or turn completion.
   * Zero-turn spawns never call this, keeping never-used sessions out of History.
   */
  recordSessionActivity(o: {
    agent: AgentRecord;
    sessionId?: string | null;
    incrementTurn?: boolean;
    promptPreview?: string | null;
    title?: string | null;
    now?: number;
  }): SessionRecord | null {
    const sid = (o.sessionId ?? o.agent.sessionId)?.trim();
    if (!sid) return null;
    const now = o.now ?? Date.now();
    const extraArgsJson =
      o.agent.extraArgs && o.agent.extraArgs.length > 0 ? JSON.stringify(o.agent.extraArgs) : null;
    const cleanTitle = sanitizeSessionTitle(o.title, {
      engine: o.agent.engine,
      agentId: o.agent.id,
      cwd: o.agent.cwd,
    });
    const cleanPrompt = sanitizePromptPreview(o.promptPreview);
    const turnInc = o.incrementTurn ? 1 : 0;

    this.db
      .prepare(
        `INSERT INTO sessions (
           engine, session_id, agent_id, agent_name, skin, cwd, extra_args_json,
           title, first_prompt, turns, started_at, last_active_at, hidden_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(engine, session_id) DO UPDATE SET
           agent_id = excluded.agent_id,
           agent_name = excluded.agent_name,
           skin = COALESCE(excluded.skin, sessions.skin),
           cwd = excluded.cwd,
           extra_args_json = COALESCE(excluded.extra_args_json, sessions.extra_args_json),
           title = COALESCE(excluded.title, sessions.title),
           first_prompt = COALESCE(sessions.first_prompt, excluded.first_prompt),
           turns = sessions.turns + excluded.turns,
           last_active_at = MAX(sessions.last_active_at, excluded.last_active_at),
           hidden_at = NULL`,
      )
      .run(
        o.agent.engine,
        sid,
        o.agent.id,
        o.agent.name,
        o.agent.skin ?? null,
        o.agent.cwd,
        extraArgsJson,
        cleanTitle,
        cleanPrompt,
        turnInc,
        now,
        now,
      );
    return this.getSession(o.agent.engine, sid);
  }

  /** Update the title of an existing recorded session without creating zero-turn rows. */
  updateSessionTitle(
    engine: Engine,
    sessionId: string,
    rawTitle: string,
    opts?: { agentId?: string; cwd?: string },
  ): boolean {
    const sid = sessionId.trim();
    if (!sid) return false;
    const clean = sanitizeSessionTitle(rawTitle, {
      engine,
      agentId: opts?.agentId,
      cwd: opts?.cwd,
    });
    if (!clean) return false;
    const info = this.db
      .prepare(
        `UPDATE sessions SET title = ?
         WHERE engine = ? AND session_id = ? AND (title IS NULL OR title != ?)`,
      )
      .run(clean, engine, sid, clean);
    return Number(info.changes) > 0;
  }

  /** Refresh `last_active_at` and clear `hidden_at` when an archived session is explicitly resumed. */
  touchSessionResumed(engine: Engine, sessionId: string, now = Date.now()): void {
    const sid = sessionId.trim();
    if (!sid) return;
    this.db
      .prepare(
        `UPDATE sessions SET last_active_at = MAX(last_active_at, ?), hidden_at = NULL
         WHERE engine = ? AND session_id = ?`,
      )
      .run(now, engine, sid);
  }

  forgetSession(engine: Engine, sessionId: string, now = Date.now()): boolean {
    const sid = sessionId.trim();
    if (!sid) return false;
    const info = this.db
      .prepare(
        'UPDATE sessions SET hidden_at = ? WHERE engine = ? AND session_id = ? AND hidden_at IS NULL',
      )
      .run(now, engine, sid);
    return Number(info.changes) > 0;
  }

  unforgetSession(engine: Engine, sessionId: string): boolean {
    const sid = sessionId.trim();
    if (!sid) return false;
    const info = this.db
      .prepare(
        'UPDATE sessions SET hidden_at = NULL WHERE engine = ? AND session_id = ? AND hidden_at IS NOT NULL',
      )
      .run(engine, sid);
    return Number(info.changes) > 0;
  }

  /**
   * True when `(engine, sessionId)` is the most recently active non-hidden session for `agentId`.
   * Used to avoid delivering queued mail meant for a newer session when resuming an older one.
   */
  isLatestSessionForAgent(engine: Engine, sessionId: string, agentId: string): boolean {
    const target = this.getSession(engine, sessionId);
    if (!target) return true;
    const newer = this.db
      .prepare(
        `SELECT 1 FROM sessions
         WHERE agent_id = ?
           AND hidden_at IS NULL
           AND NOT (engine = ? AND session_id = ?)
           AND last_active_at > ?
         LIMIT 1`,
      )
      .get(agentId, engine, sessionId, target.lastActiveAt);
    return newer === undefined;
  }

  /** Resolve a CLI `fleacircus agent resume <name|session-prefix>` query to a unique SessionRecord. */
  findSessionForResume(query: string): { session: SessionRecord | null; error?: string } {
    const clean = query.trim();
    if (!clean) return { session: null, error: 'session name or id prefix is required' };

    // 1. Exact session_id match
    const exactRows = this.db
      .prepare('SELECT * FROM sessions WHERE session_id = ? ORDER BY last_active_at DESC')
      .all(clean) as unknown as RawSessionRow[];
    if (exactRows.length === 1 && exactRows[0]) {
      return { session: mapSession(exactRows[0]) };
    }
    if (exactRows.length > 1) {
      return {
        session: null,
        error: `ambiguous session id "${clean}" across engines (${exactRows.map((r) => r.engine).join(', ')})`,
      };
    }

    // 2. Session ID prefix match (>= 4 chars)
    if (clean.length >= 4) {
      const prefixRows = this.db
        .prepare(
          `SELECT * FROM sessions
           WHERE hidden_at IS NULL AND lower(session_id) LIKE ?
           ORDER BY last_active_at DESC LIMIT 5`,
        )
        .all(`${clean.toLowerCase()}%`) as unknown as RawSessionRow[];
      if (prefixRows.length === 1 && prefixRows[0]) {
        return { session: mapSession(prefixRows[0]) };
      }
      if (prefixRows.length > 1) {
        const list = prefixRows.map((r) => `${r.agent_id}:${r.session_id.slice(0, 8)}`).join(', ');
        return { session: null, error: `ambiguous session prefix "${clean}": ${list}` };
      }
    }

    // 3. Most recent non-hidden session for agent_id / agent_name
    const slug = slugifyAgentId(clean);
    const byName = this.db
      .prepare(
        `SELECT * FROM sessions
         WHERE hidden_at IS NULL AND (agent_id = ? OR lower(agent_name) = lower(?))
         ORDER BY last_active_at DESC LIMIT 1`,
      )
      .get(slug, clean) as RawSessionRow | undefined;
    if (byName) {
      return { session: mapSession(byName) };
    }

    return { session: null, error: `no archived session found for "${clean}"` };
  }

  /**
   * List recorded sessions ordered by `last_active_at DESC`, enriched with live-agent state,
   * name-collision status, and `existsSync(cwd)` checks (deduplicated per distinct directory).
   * Empty queries return closed sessions unless `includeLive` is true; non-empty queries search both.
   */
  listSessions(opts?: {
    query?: string;
    includeLive?: boolean;
    limit?: number;
  }): SessionListResult {
    const query = opts?.query?.trim() ?? '';
    const terms = query
      ? query
          .toLowerCase()
          .split(/\s+/)
          .filter((t) => t.length > 0)
      : [];
    const searching = terms.length > 0;
    const includeLive = Boolean(opts?.includeLive) || searching;
    const limit = Math.max(
      1,
      Math.min(MAX_SESSION_LIST_LIMIT, Math.floor(opts?.limit ?? DEFAULT_SESSION_LIST_LIMIT)),
    );

    const liveAgents = this.listAgents(false);
    const liveBySessionKey = new Map<string, AgentRecord>();
    const liveById = new Map<string, AgentRecord>();
    for (const a of liveAgents) {
      liveById.set(a.id, a);
      if (a.sessionId) {
        liveBySessionKey.set(`${a.engine}:${a.sessionId}`, a);
      }
    }

    const rawRows = this.db
      .prepare('SELECT * FROM sessions WHERE hidden_at IS NULL ORDER BY last_active_at DESC')
      .all() as unknown as RawSessionRow[];

    const matched: SessionRecord[] = [];
    for (const raw of rawRows) {
      const rec = mapSession(raw);
      const liveMatch = liveBySessionKey.get(`${rec.engine}:${rec.sessionId}`) ?? null;
      if (liveMatch && !includeLive) continue;

      if (searching) {
        const hay = [
          rec.agentName,
          rec.agentId,
          liveMatch ? liveMatch.name : '',
          liveMatch ? liveMatch.id : '',
          rec.title ?? '',
          rec.firstPrompt ?? '',
          rec.cwd,
          rec.engine,
          rec.sessionId,
        ]
          .join(' ')
          .toLowerCase();
        if (!terms.every((t) => hay.includes(t))) continue;
      }

      const nameHolder = !liveMatch ? (liveById.get(rec.agentId) ?? null) : null;
      rec.liveAgentId = liveMatch ? liveMatch.id : null;
      rec.liveAgentState = liveMatch ? liveMatch.state : null;
      rec.nameConflictAgentId = nameHolder ? nameHolder.id : null;
      matched.push(rec);
    }

    const total = matched.length;
    const sliced = matched.slice(0, limit);
    const cwdExistsCache = new Map<string, boolean>();
    for (const rec of sliced) {
      let ok = cwdExistsCache.get(rec.cwd);
      if (ok === undefined) {
        ok = existsSync(rec.cwd);
        cwdExistsCache.set(rec.cwd, ok);
      }
      rec.missingCwd = !ok;
    }

    return { sessions: sliced, total };
  }

  // ── Events ──

  appendEvent(kind: string, agentId: string | null, payload: Record<string, unknown>): void {
    this.db
      .prepare('INSERT INTO events (ts, kind, agent_id, payload) VALUES (?, ?, ?, ?)')
      .run(Date.now(), kind, agentId, JSON.stringify(payload));
  }

  recentEvents(limit = 50): EventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?')
      .all(limit) as Array<{
      id: number;
      ts: number;
      kind: string;
      agent_id: string | null;
      payload: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      kind: r.kind,
      agentId: r.agent_id,
      payload: JSON.parse(r.payload) as Record<string, unknown>,
    }));
  }
}
