import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import type * as net from 'node:net';
import { dirname } from 'node:path';
import {
  attachLineReader,
  ensureSecureDir,
  probeAndListen,
  writeJsonLine,
} from '../shared/protocol.js';
import type { AgentRecord, HookPayload, HookReply } from '../shared/types.js';
import type { HubDb } from './db.js';
import { ENGINE_TRAITS, buildOrientationPrompt } from './engines.js';
import { classifyTurnEnd } from './turnClassifier.js';

export interface HookServerCallbacks {
  onAgentChanged(agent: AgentRecord): void;
  onWorkingActivity?(agentId: string): void;
  onPromptSubmitted?(agentId: string, info?: { sessionId?: string; promptPreview?: string }): void;
  /** Called on `agy` PreInvocation when already `working` (e.g. `--prompt` spawn) so the session row + `first_prompt` are recorded before `StateUpdate` / `turn_end`. */
  onSessionActivity?(agentId: string, info?: { sessionId?: string; promptPreview?: string }): void;
  onTurnCompleted?(agentId: string, info?: { sessionId?: string; lastText?: string }): void;
  onSessionTitle?(agentId: string, title: string, sessionId?: string): void;
  onMailAcked?(agentId: string, count: number): void;
  onHookProcessed?(agentId: string): void;
  /** Strictly isolated callback for `subagent_*` events; never mutates parent agent state, sessionId, model, orientation, or mail. */
  onSubagentEvent?(agent: AgentRecord, payload: HookPayload): void;
  /** Called on parent `turn_end` when `activeSubagentIds` is reported (e.g. Claude `Stop.background_tasks`). */
  onParentStop?(agentId: string, activeSubagentIds: readonly string[]): void;
  /** Called on parent `session_end` (`SessionEnd`) or `session_start` with `source === 'clear'` to drop stale subagents. */
  onSessionEnd?(agentId: string): void;
}

const MAX_ACTIVITY_LEN = 22;
const DEFAULT_IN_FLIGHT_TTL_MS = 15_000;

/** Tools that block waiting on an operator dialog even in YOLO / auto-approve mode. */
const BLOCKING_OPERATOR_TOOLS = new Set(['askuserquestion', 'exitplanmode', 'ask_question']);

function normalizeToolName(raw: string): string {
  return sanitizeFragment(raw)
    .replace(/^default_api:/i, '')
    .replace(/^mcp__[^_]+__/i, '')
    .replace(/^[A-Za-z_][A-Za-z0-9_]*\./, '')
    .toLowerCase();
}

export function isBlockingOperatorTool(tool?: string): boolean {
  if (typeof tool !== 'string' || !tool.trim()) return false;
  return BLOCKING_OPERATOR_TOOLS.has(normalizeToolName(tool));
}

const TOOL_LABELS: Record<string, string> = {
  read: 'Read',
  read_file: 'Read',
  edit: 'Edit',
  edit_file: 'Edit',
  search_replace: 'Edit',
  multiedit: 'Edit',
  multi_edit: 'Edit',
  write: 'Write',
  write_file: 'Write',
  bash: 'Bash',
  run_command: 'Bash',
  shell: 'Bash',
  execute: 'Bash',
  grep: 'Grep',
  grep_search: 'Grep',
  ripgrep: 'Grep',
  glob: 'Find',
  find: 'Find',
  find_by_name: 'Find',
  list_dir: 'Find',
  ls: 'Find',
  websearch: 'Search',
  web_search: 'Search',
  search_web: 'Search',
  webfetch: 'Fetch',
  web_fetch: 'Fetch',
  agent: 'Agent',
  subagenthandback: 'Handing back',
  todowrite: 'Todo',
  todo: 'Todo',
};

function sanitizeFragment(raw: string): string {
  // Collapse whitespace and strip ASCII control characters
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    out += code < 32 || code === 127 ? ' ' : raw[i];
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function truncateActivity(text: string, maxLen = MAX_ACTIVITY_LEN): string {
  const clean = sanitizeFragment(text);
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

export function formatToolActivity(tool?: string, detail?: string): string {
  const rawTool = typeof tool === 'string' ? sanitizeFragment(tool) : '';
  if (!rawTool) return 'working…';

  // Strip common MCP / API / Vibe tool-group namespace prefixes for readable short labels
  const stripped = rawTool
    .replace(/^default_api:/i, '')
    .replace(/^mcp__[^_]+__/i, '')
    .replace(/^[A-Za-z_][A-Za-z0-9_]*\./, '');
  const label = TOOL_LABELS[stripped.toLowerCase()] ?? stripped;

  let cleanDetail = typeof detail === 'string' ? sanitizeFragment(detail) : '';
  if (cleanDetail) {
    // Defense-in-depth: never render full paths even if a caller sent one
    if (cleanDetail.includes('/') || cleanDetail.includes('\\')) {
      cleanDetail =
        cleanDetail
          .replace(/[\\/]+$/, '')
          .split(/[\\/]/)
          .pop() ?? '';
    }
    if (cleanDetail.toLowerCase() === label.toLowerCase()) {
      cleanDetail = '';
    }
  }

  return truncateActivity(cleanDetail ? `${label} ${cleanDetail}` : label);
}

/**
 * Ingest normalized lifecycle hook events from claude, pi, agy, and vibe.
 * Replies with { ok, unreadCount } so official Stop hooks can deliver mail (D7).
 * Also maintains an ephemeral in-memory live activity label per agent for floor speech bubbles.
 */
/** Unix NDJSON hook ingest server handling engine lifecycle events and Stop-hook mail checks. */
export class HookServer {
  private server: net.Server | null = null;
  private readonly activities = new Map<string, string>();
  private readonly inFlightTokens = new Map<
    string,
    { agentId: string; mailIds: number[]; expiresAt: number }
  >();
  private readonly pointerSentIds = new Map<string, Set<number>>();
  /** Agents whose most recent `turn_end` reported active background tasks/subagents. */
  private readonly backgroundActiveIds = new Set<string>();

  constructor(
    private readonly hooksSock: string,
    private readonly db: HubDb,
    private readonly cb: HookServerCallbacks,
  ) {}

  async start(): Promise<void> {
    ensureSecureDir(dirname(this.hooksSock));
    this.server = await probeAndListen(this.hooksSock, (sock) => this.onConn(sock));
  }

  async stop(): Promise<void> {
    this.inFlightTokens.clear();
    this.pointerSentIds.clear();
    this.backgroundActiveIds.clear();
    if (this.server) {
      await new Promise<void>((resolve) => this.server?.close(() => resolve()));
      this.server = null;
    }
    try {
      if (existsSync(this.hooksSock)) unlinkSync(this.hooksSock);
    } catch {
      /* ignore */
    }
  }

  /** Return the current ephemeral activity label for an agent, or null. */
  getActivity(agentId: string): string | null {
    return this.activities.get(agentId) ?? null;
  }

  /** Attach the current ephemeral live activity label and background flag to an AgentRecord snapshot. */
  attachActivity(agent: AgentRecord): AgentRecord {
    return {
      ...agent,
      activity: this.getActivity(agent.id),
      backgroundActive: this.isBackgroundActive(agent.id),
    };
  }

  /** Return true if the agent's most recent `turn_end` reported active background work. */
  isBackgroundActive(agentId: string): boolean {
    return this.backgroundActiveIds.has(agentId);
  }

  /** Clear any live activity label and background flag for an agent. */
  clearActivity(agentId: string): boolean {
    const bgChanged = this.setBackgroundActive(agentId, false);
    const actChanged = this.setActivity(agentId, null);
    return actChanged || bgChanged;
  }

  /** Clear deduplicated >4KB pointer history for an agent (e.g. after `mail.inbox` drains). */
  clearPointerHistory(agentId: string): void {
    this.pointerSentIds.delete(agentId);
  }

  private setBackgroundActive(agentId: string, active: boolean): boolean {
    const had = this.backgroundActiveIds.has(agentId);
    if (active) {
      this.backgroundActiveIds.add(agentId);
    } else {
      this.backgroundActiveIds.delete(agentId);
    }
    return had !== active;
  }

  private setActivity(agentId: string, text: string | null): boolean {
    const prevText = this.getActivity(agentId);
    if (text === null) {
      this.activities.delete(agentId);
      return prevText !== null;
    }
    this.activities.set(agentId, text);
    return prevText !== text;
  }

  private onConn(socket: net.Socket): void {
    socket.on('error', () => {
      /* ignore short-lived hook client resets */
    });
    attachLineReader(socket, (line) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        writeJsonLine(socket, { ok: false, unreadCount: 0 } satisfies HookReply);
        socket.end();
        return;
      }
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof (parsed as Record<string, unknown>).agentId !== 'string' ||
        !(parsed as Record<string, unknown>).agentId ||
        typeof (parsed as Record<string, unknown>).event !== 'string'
      ) {
        writeJsonLine(socket, { ok: false, unreadCount: 0 } satisfies HookReply);
        socket.end();
        return;
      }
      try {
        const reply = this.processHook(parsed as HookPayload);
        writeJsonLine(socket, reply);
      } catch (err) {
        process.stderr.write(
          `[hub/hooks] error processing hook: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        writeJsonLine(socket, { ok: false, unreadCount: 0 } satisfies HookReply);
      }
      socket.end();
    });
  }

  private pruneExpiredTokens(now = Date.now()): void {
    for (const [token, entry] of this.inFlightTokens) {
      if (entry.expiresAt <= now) {
        this.inFlightTokens.delete(token);
      }
    }
  }

  private clearTokensForAgent(agentId: string): void {
    for (const [token, entry] of this.inFlightTokens) {
      if (entry.agentId === agentId) {
        this.inFlightTokens.delete(token);
      }
    }
  }

  private drainMailForHook(
    agentId: string,
    opts: { deduplicatePointer?: boolean } = {},
  ): HookReply {
    const drained = this.db.drainMailInFlight(agentId);
    if (drained.mails.length === 0) {
      return { ok: true, unreadCount: 0, mailCount: 0 };
    }
    if (drained.overflow) {
      if (opts.deduplicatePointer) {
        let seen = this.pointerSentIds.get(agentId);
        const hasUnseen = drained.mails.some((m) => !seen?.has(m.id));
        if (!hasUnseen) {
          return { ok: true, unreadCount: 0 };
        }
        if (!seen) {
          seen = new Set<number>();
          this.pointerSentIds.set(agentId, seen);
        }
        for (const m of drained.mails) seen.add(m.id);
      }
      return {
        ok: true,
        unreadCount: drained.mails.length,
        mailCount: drained.mails.length,
      };
    }
    if (drained.inlineText !== undefined) {
      const deliveryToken = randomUUID();
      this.inFlightTokens.set(deliveryToken, {
        agentId,
        mailIds: drained.mails.map((m) => m.id),
        expiresAt: Date.now() + DEFAULT_IN_FLIGHT_TTL_MS,
      });
      return {
        ok: true,
        unreadCount: drained.mails.length,
        inlineMail: drained.inlineText,
        mailCount: drained.mails.length,
        deliveryToken,
      };
    }
    return { ok: true, unreadCount: 0, mailCount: 0 };
  }

  processHook(payload: HookPayload): HookReply {
    if (!payload || typeof payload.agentId !== 'string' || !payload.agentId) {
      return { ok: false, unreadCount: 0 };
    }
    const agent = this.db.getAgent(payload.agentId);
    if (!agent || agent.state === 'exited') {
      return { ok: false, unreadCount: 0 };
    }
    // Reject hooks from a nested CLI of another engine inheriting FLEACIRCUS_* env vars
    // (e.g. a claude agent invoking `agy -p` in Bash).
    if (payload.engine && payload.engine !== agent.engine) {
      return { ok: false, unreadCount: 0 };
    }

    // Subagent lifecycle hooks are strictly isolated from parent state, sessionId, model,
    // orientation, and mail delivery.
    if (
      payload.event === 'subagent_start' ||
      payload.event === 'subagent_activity' ||
      payload.event === 'subagent_stop'
    ) {
      this.cb.onSubagentEvent?.(agent, payload);
      return { ok: true, unreadCount: 0 };
    }

    this.db.releaseExpiredInFlightMail();
    this.pruneExpiredTokens();

    const modelUpdate =
      typeof payload.model === 'string' && payload.model.trim()
        ? this.db.setAgentModel(agent.id, payload.model)
        : { agent, changed: false };
    const modelChanged = modelUpdate.changed;

    if (typeof payload.sessionId === 'string' && payload.sessionId.trim()) {
      this.db.setAgentSessionId(agent.id, payload.sessionId);
    }
    const effectiveSessionId =
      (typeof payload.sessionId === 'string' && payload.sessionId.trim()) ||
      agent.sessionId?.trim() ||
      undefined;
    const promptPreview =
      typeof payload.promptPreview === 'string' && payload.promptPreview.trim()
        ? payload.promptPreview
        : undefined;

    const unreadCount = this.db.unreadMailCount(agent.id);

    switch (payload.event) {
      case 'orientation_ack': {
        this.db.markOrientationDelivered(
          agent.id,
          payload.orientationKey ?? payload.sessionId,
          payload.sessionId,
        );
        return { ok: true, unreadCount };
      }

      case 'mail_ack': {
        this.pointerSentIds.delete(agent.id);
        const token =
          typeof payload.deliveryToken === 'string' && payload.deliveryToken
            ? payload.deliveryToken
            : null;
        if (token) {
          const entry = this.inFlightTokens.get(token);
          if (entry && entry.agentId === agent.id) {
            this.inFlightTokens.delete(token);
            const acked = this.db.ackMailIds(agent.id, entry.mailIds);
            if (acked > 0) {
              this.cb.onMailAcked?.(agent.id, acked);
            }
          }
        }
        return { ok: true, unreadCount: this.db.unreadMailCount(agent.id) };
      }

      case 'session_start': {
        if (payload.source === 'clear') {
          this.cb.onSessionEnd?.(agent.id);
        }
        const bgChanged = this.setBackgroundActive(agent.id, false);
        const actChanged = this.setActivity(agent.id, null);
        // `compact` keeps current state & atPrompt untouched; `clear` resets to idle;
        // `startup`/`resume` only move spawning/working -> idle and preserve `waiting`.
        if (payload.source === 'compact') {
          if (actChanged || bgChanged || modelChanged) {
            this.cb.onAgentChanged(this.attachActivity(modelUpdate.agent ?? agent));
          }
          this.cb.onHookProcessed?.(agent.id);
          return { ok: true, unreadCount };
        }
        const nextState =
          payload.source === 'clear' ? 'idle' : agent.state === 'waiting' ? 'waiting' : 'idle';
        const res = this.db.setAgentState(agent.id, nextState, { atPrompt: true });
        if (res.agent && (res.changed || actChanged || bgChanged || modelChanged)) {
          this.cb.onAgentChanged(this.attachActivity(res.agent));
        }
        this.cb.onHookProcessed?.(agent.id);
        return { ok: true, unreadCount };
      }

      case 'session_end': {
        this.cb.onSessionEnd?.(agent.id);
        if (modelChanged) {
          this.cb.onAgentChanged(this.attachActivity(modelUpdate.agent ?? agent));
        }
        return { ok: true, unreadCount };
      }

      case 'prompt_submit': {
        const bgChanged = this.setBackgroundActive(agent.id, false);
        // Release any un-acked in-flight mail (e.g. Esc-cancelled Stop) so it redelivers cleanly now.
        this.db.releaseInFlightMail(agent.id);
        this.clearTokensForAgent(agent.id);
        this.cb.onPromptSubmitted?.(agent.id, {
          sessionId: effectiveSessionId,
          promptPreview,
        });
        const actChanged = this.setActivity(agent.id, 'thinking…');
        const res = this.db.setAgentState(agent.id, 'working', { atPrompt: false });
        this.cb.onWorkingActivity?.(agent.id);
        if (res.agent && (res.changed || actChanged || bgChanged || modelChanged)) {
          this.cb.onAgentChanged(this.attachActivity(res.agent));
        }
        if (unreadCount > 0 && ENGINE_TRAITS[agent.engine].drainsMailOnPromptSubmit) {
          return this.drainMailForHook(agent.id);
        }
        return { ok: true, unreadCount };
      }

      case 'tool_start': {
        const bgChanged = this.setBackgroundActive(agent.id, false);
        const isAgyPreInvocation = agent.engine === 'agy' && payload.detail === 'pre_invocation';
        // Bob #4: Only clear dirty draft / wakePending on a new turn (prevState !== 'working').
        if (isAgyPreInvocation) {
          if (agent.state !== 'working') {
            this.db.releaseInFlightMail(agent.id);
            this.clearTokensForAgent(agent.id);
            this.cb.onPromptSubmitted?.(agent.id, {
              sessionId: effectiveSessionId,
              promptPreview,
            });
          } else {
            this.cb.onSessionActivity?.(agent.id, {
              sessionId: effectiveSessionId,
              promptPreview,
            });
          }
        }
        const orientationKey = payload.orientationKey ?? payload.sessionId;
        const pendingOrientation =
          isAgyPreInvocation &&
          ENGINE_TRAITS[agent.engine].orientationDelivery === 'pre_invocation' &&
          this.db.needsOrientation(agent.id, orientationKey)
            ? buildOrientationPrompt(agent.id, agent.cwd)
            : undefined;
        if (!isAgyPreInvocation && isBlockingOperatorTool(payload.tool)) {
          const actChanged = this.setActivity(agent.id, null);
          const res = this.db.setAgentState(agent.id, 'waiting', { atPrompt: false });
          if (res.agent && (res.changed || actChanged || bgChanged || modelChanged)) {
            this.cb.onAgentChanged(this.attachActivity(res.agent));
          }
          return pendingOrientation
            ? { ok: true, unreadCount, orientation: pendingOrientation }
            : { ok: true, unreadCount };
        }
        const label = isAgyPreInvocation
          ? 'working…'
          : formatToolActivity(payload.tool, payload.detail);
        const actChanged = this.setActivity(agent.id, label);
        const res = this.db.setAgentState(agent.id, 'working', { atPrompt: false });
        this.cb.onWorkingActivity?.(agent.id);
        if (res.agent && (res.changed || actChanged || bgChanged || modelChanged)) {
          this.cb.onAgentChanged(this.attachActivity(res.agent));
        }
        const reply: HookReply =
          isAgyPreInvocation && unreadCount > 0
            ? this.drainMailForHook(agent.id, { deduplicatePointer: true })
            : { ok: true, unreadCount };
        if (pendingOrientation) {
          reply.orientation = pendingOrientation;
        }
        return reply;
      }

      case 'tool_end': {
        const bgChanged = this.setBackgroundActive(agent.id, false);
        const actChanged = this.setActivity(agent.id, 'working…');
        const res = this.db.setAgentState(agent.id, 'working', { atPrompt: false });
        this.cb.onWorkingActivity?.(agent.id);
        if (res.agent && (res.changed || actChanged || bgChanged || modelChanged)) {
          this.cb.onAgentChanged(this.attachActivity(res.agent));
        }
        return { ok: true, unreadCount };
      }

      case 'permission_prompt': {
        const actChanged = this.setActivity(agent.id, null);
        const res = this.db.setAgentState(agent.id, 'waiting', { atPrompt: false });
        if (res.agent && (res.changed || actChanged || modelChanged)) {
          this.cb.onAgentChanged(this.attachActivity(res.agent));
        }
        return { ok: true, unreadCount };
      }

      case 'idle_prompt': {
        // Backstop for operator-cancelled turns (e.g. Claude Esc): act only when currently working.
        // Never overwrite an earlier permission_prompt wait (which already has state='waiting').
        if (agent.state !== 'working') {
          if (modelChanged) {
            this.cb.onAgentChanged(this.attachActivity(modelUpdate.agent ?? agent));
          }
          return { ok: true, unreadCount };
        }
        const bgChanged = this.setBackgroundActive(agent.id, false);
        const actChanged = this.setActivity(agent.id, null);
        const res = this.db.setAgentState(agent.id, 'idle', { atPrompt: true });
        if (res.agent && (res.changed || actChanged || bgChanged || modelChanged)) {
          this.cb.onAgentChanged(this.attachActivity(res.agent));
        }
        this.cb.onTurnCompleted?.(agent.id, { sessionId: effectiveSessionId });
        return { ok: true, unreadCount };
      }

      case 'state_update': {
        if (typeof payload.title === 'string' && payload.title.trim()) {
          this.cb.onSessionTitle?.(agent.id, payload.title, effectiveSessionId);
        }
        const stateDetail =
          typeof payload.detail === 'string' ? payload.detail.trim().toLowerCase() : '';
        if (payload.confirmationPending) {
          const actChanged = this.setActivity(agent.id, null);
          const res = this.db.setAgentState(agent.id, 'waiting', { atPrompt: false });
          if (res.agent && (res.changed || actChanged || modelChanged)) {
            this.cb.onAgentChanged(this.attachActivity(res.agent));
          }
          this.cb.onHookProcessed?.(agent.id);
          return { ok: true, unreadCount };
        }
        if (stateDetail === 'idle') {
          // Never override an active turn (`working`) or downgrade a waiting-for-human `!` turn.
          // Resolves boot/restore readiness (`spawning`/`idle`/`waiting` with atPrompt=false) to atPrompt=true.
          if (agent.state === 'working') {
            if (modelChanged) {
              this.cb.onAgentChanged(this.attachActivity(modelUpdate.agent ?? agent));
            }
            return { ok: true, unreadCount };
          }
          const nextState = agent.state === 'waiting' ? 'waiting' : 'idle';
          const actChanged = this.setActivity(agent.id, null);
          const res = this.db.setAgentState(agent.id, nextState, { atPrompt: true });
          if (res.agent && (res.changed || actChanged || modelChanged)) {
            this.cb.onAgentChanged(this.attachActivity(res.agent));
          }
          this.cb.onHookProcessed?.(agent.id);
          return { ok: true, unreadCount };
        }
        if (
          (stateDetail === 'working' ||
            stateDetail === 'tool_use' ||
            stateDetail === 'reviewing') &&
          agent.state === 'waiting' &&
          !agent.atPrompt
        ) {
          // Confirmation dialog resolved into active work.
          const actChanged = this.setActivity(agent.id, 'working…');
          const res = this.db.setAgentState(agent.id, 'working', { atPrompt: false });
          this.cb.onWorkingActivity?.(agent.id);
          if (res.agent && (res.changed || actChanged || modelChanged)) {
            this.cb.onAgentChanged(this.attachActivity(res.agent));
          }
          return { ok: true, unreadCount };
        }
        if (modelChanged) {
          this.cb.onAgentChanged(this.attachActivity(modelUpdate.agent ?? agent));
        }
        return { ok: true, unreadCount };
      }

      case 'turn_end': {
        this.pointerSentIds.delete(agent.id);
        if (Array.isArray(payload.activeSubagentIds)) {
          this.cb.onParentStop?.(agent.id, payload.activeSubagentIds);
        }
        let finalUnread = unreadCount;
        // D7/D7b: If unread mail will cause the Stop hook to continue the turn, stay working!
        if (unreadCount > 0 && !payload.stopHookActive) {
          const reply = this.drainMailForHook(agent.id);
          if (reply.unreadCount > 0) {
            const bgChanged = this.setBackgroundActive(agent.id, false);
            const actChanged = this.setActivity(agent.id, 'working…');
            const res = this.db.setAgentState(agent.id, 'working', { atPrompt: false });
            this.cb.onWorkingActivity?.(agent.id);
            if (res.agent && (res.changed || actChanged || bgChanged || modelChanged)) {
              this.cb.onAgentChanged(this.attachActivity(res.agent));
            }
            this.cb.onTurnCompleted?.(agent.id, { sessionId: effectiveSessionId });
            return reply;
          }
          finalUnread = 0;
        }
        const actChanged = this.setActivity(agent.id, null);
        const bgActive = Boolean(payload.backgroundActive);
        const bgChanged = this.setBackgroundActive(agent.id, bgActive);
        const nextState = classifyTurnEnd({
          lastText: payload.lastText,
          stopReason: payload.stopReason,
          backgroundActive: bgActive,
        });
        const res = this.db.setAgentState(agent.id, nextState, { atPrompt: true });
        if (res.agent && (res.changed || actChanged || bgChanged || modelChanged)) {
          this.cb.onAgentChanged(this.attachActivity(res.agent));
        }
        this.cb.onTurnCompleted?.(agent.id, {
          sessionId: effectiveSessionId,
          lastText: payload.lastText,
        });
        return { ok: true, unreadCount: finalUnread };
      }

      default:
        return { ok: true, unreadCount };
    }
  }
}
