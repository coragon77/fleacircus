import type { AgentExitedRecord, HubPushMessage } from '../../../shared/ipc.js';
import {
  type CharacterGender,
  type SkinDescriptor,
  fnv1aHash,
  getRosterDisplayName,
  inferNameGender,
  pickDefaultSkin,
} from '../../../shared/skins.js';
import type {
  AgentRecord,
  Engine,
  HubHealth,
  MailKind,
  SwarmWorkerRecord,
} from '../../../shared/types.js';

export {
  type CharacterGender,
  type SkinDescriptor,
  getRosterDisplayName,
  inferNameGender,
  pickDefaultSkin,
};

export type ShiftMode = 'day' | 'night';

export interface MailVisualEvent {
  seq: number;
  fromId: string;
  toId: string;
  kind: MailKind;
}

const MAX_RECENT_MAIL_EVENTS = 32;

export interface CockpitState {
  hubConnected: boolean;
  hubHydrated: boolean;
  health: HubHealth | null;
  defaultArgs: Partial<Record<Engine, string[]>>;
  agents: AgentRecord[];
  exitedAgents: Record<string, AgentExitedRecord>;
  retiringIds: Record<string, true>;
  unreadByAgent: Record<string, number>;
  detachErrors: Record<string, string>;
  selectedAgentId: string | null;
  swarmWorkers: SwarmWorkerRecord[];
  selectedSwarmWorkerId: string | null;
  shift: ShiftMode;
  tickerText: string;
  lastMailEvent: MailVisualEvent | null;
  recentMailEvents: MailVisualEvent[];
}

export type CockpitAction =
  | { type: 'hub'; msg: HubPushMessage }
  | { type: 'selectAgent'; agentId: string | null }
  | { type: 'selectSwarmWorker'; workerId: string | null }
  | { type: 'setShift'; shift: ShiftMode }
  | { type: 'dismissExited'; agentId: string }
  | { type: 'markRetiring'; agentId: string }
  | { type: 'clearRetiring'; agentId: string }
  | { type: 'clearDetachError'; agentId: string }
  | { type: 'setDetachError'; agentId: string; error: string };

/** Create the initial disconnected cockpit state. */
export function createInitialState(initialShift: ShiftMode = 'day'): CockpitState {
  return {
    hubConnected: false,
    hubHydrated: false,
    health: null,
    defaultArgs: {},
    agents: [],
    exitedAgents: {},
    retiringIds: {},
    unreadByAgent: {},
    detachErrors: {},
    selectedAgentId: null,
    swarmWorkers: [],
    selectedSwarmWorkerId: null,
    shift: initialShift,
    tickerText: 'Connecting to fleacircus hub…',
    lastMailEvent: null,
    recentMailEvents: [],
  };
}

/**
 * Sticky, collision-free character skin assignment for live agents.
 * Priority:
 *   1. Authoritative DB skin (`pinned[id]`), persisted in SQLite `agents.skin`.
 *   2. Legacy operator choice (`preferred[id]` from localStorage for pre-migration rows),
 *      if valid and not already claimed.
 *   3. Sticky previous skin (`previous.get(id)`) so adding a new agent never shifts
 *      an existing agent's face on the floor.
 *   4. Gender-matched deterministic hash + linear probe (with full-roster fallback).
 */
export function assignSkinIndices(
  agentIds: readonly string[],
  skinsOrCount: number | readonly SkinDescriptor[] = 18,
  previous?: ReadonlyMap<string, number>,
  preferred?: Readonly<Record<string, number>>,
  pinned?: Readonly<Record<string, number>>,
): Map<string, number> {
  const result = new Map<string, number>();
  const used = new Set<number>();
  const activeSet = new Set(agentIds);
  const skinList: readonly SkinDescriptor[] | null =
    typeof skinsOrCount === 'number' ? null : skinsOrCount;
  const skinCount: number = typeof skinsOrCount === 'number' ? skinsOrCount : skinsOrCount.length;
  if (skinCount <= 0) return result;
  const validIndices = skinList ? new Set(skinList.map((s) => s.index)) : null;
  const isValidSkin = (idx: number): boolean =>
    Number.isInteger(idx) && (validIndices ? validIndices.has(idx) : idx >= 0 && idx < skinCount);

  if (pinned) {
    for (const id of [...activeSet].sort()) {
      const pin = pinned[id];
      if (pin !== undefined && isValidSkin(pin)) {
        result.set(id, pin);
        used.add(pin);
      }
    }
  }

  if (preferred) {
    for (const id of [...activeSet].sort()) {
      if (result.has(id)) continue;
      const pref = preferred[id];
      if (pref !== undefined && isValidSkin(pref) && !used.has(pref)) {
        result.set(id, pref);
        used.add(pref);
      }
    }
  }

  if (previous) {
    for (const [id, skin] of previous) {
      if (activeSet.has(id) && !result.has(id) && isValidSkin(skin) && !used.has(skin)) {
        result.set(id, skin);
        used.add(skin);
      }
    }
  }

  const unassigned = [...activeSet].filter((id) => !result.has(id)).sort();
  for (const id of unassigned) {
    let idx: number;
    if (skinList) {
      idx = pickDefaultSkin(id, skinList, used);
    } else {
      const start = fnv1aHash(id) % skinCount;
      idx = start;
      for (let probe = 0; probe < skinCount; probe++) {
        const cand = (start + probe) % skinCount;
        if (!used.has(cand)) {
          idx = cand;
          break;
        }
      }
    }
    used.add(idx);
    result.set(id, idx);
  }
  return result;
}

/**
 * Derive the initial `(name, nameAutoFilled)` state when SpawnModal opens:
 * picks the first character whose avatar skin and slugified roster name are
 * both unused by live agents so the dialog opens ready to hire with the
 * preselected avatar's name.
 */
export function resolveInitialSpawnName(
  characters: readonly SkinDescriptor[],
  liveIds: ReadonlySet<string>,
  usedSkins: ReadonlySet<number>,
): { name: string; nameAutoFilled: boolean } {
  for (const ch of characters) {
    if (usedSkins.has(ch.index)) continue;
    const label = getRosterDisplayName(ch.index, ch.name);
    const slug = label
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (label && slug && !liveIds.has(slug)) {
      return { name: label, nameAutoFilled: true };
    }
  }
  return { name: '', nameAutoFilled: false };
}

/**
 * Derive the next `(name, nameAutoFilled)` state when the user clicks an avatar portrait
 * in SpawnModal: fills the character's display name if the field is empty (or was itself
 * auto-filled from an earlier portrait click), and leaves user-typed names untouched.
 */
export function resolveNameOnAvatarPick(
  currentName: string,
  nameAutoFilled: boolean,
  characterName: string,
): { name: string; nameAutoFilled: boolean } {
  const displayName = characterName.replaceAll('_', ' ').trim();
  if (!displayName) return { name: currentName, nameAutoFilled };
  if (!currentName.trim() || nameAutoFilled) {
    return { name: displayName, nameAutoFilled: true };
  }
  return { name: currentName, nameAutoFilled: false };
}

/** Parse a shell-style extra CLI flags string into an argv array without invoking a shell. */
export function parseExtraArgs(raw: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (const ch of raw.trim()) {
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        out.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx === -1) return [...list, item];
  const next = [...list];
  next[idx] = item;
  return next;
}

/**
 * Return the coordinator agent ID whose swarm strip should be shown in AgentBar, or null.
 * A swarm strip is shown only when either a worker of that swarm is selected (taking precedence
 * over `selectedAgentId`, since clicking a floor robot leaves `selectedAgentId` on the previous pane)
 * or its parent coordinator agent is selected.
 */
export function resolveVisibleSwarmParentId(
  selectedAgentId: string | null,
  selectedSwarmWorkerId: string | null,
  swarmWorkers: readonly SwarmWorkerRecord[],
): string | null {
  if (selectedSwarmWorkerId !== null) {
    const selectedWorker = swarmWorkers.find((w) => w.id === selectedSwarmWorkerId);
    if (selectedWorker) return selectedWorker.parentAgentId;
  }
  if (selectedAgentId !== null && swarmWorkers.some((w) => w.parentAgentId === selectedAgentId)) {
    return selectedAgentId;
  }
  return null;
}

/** Pure state reducer for all hub events and operator UI interactions. */
export function reduceCockpit(state: CockpitState, action: CockpitAction): CockpitState {
  switch (action.type) {
    case 'selectAgent':
      return {
        ...state,
        selectedAgentId: action.agentId,
        selectedSwarmWorkerId: null,
      };
    case 'selectSwarmWorker':
      return {
        ...state,
        selectedSwarmWorkerId: action.workerId,
      };
    case 'setShift':
      return { ...state, shift: action.shift };
    case 'dismissExited': {
      const nextExited = { ...state.exitedAgents };
      Reflect.deleteProperty(nextExited, action.agentId);
      const nextSelected =
        state.selectedAgentId === action.agentId
          ? (state.agents[0]?.id ?? null)
          : state.selectedAgentId;
      return { ...state, exitedAgents: nextExited, selectedAgentId: nextSelected };
    }
    case 'markRetiring': {
      const nextRetiring: Record<string, true> = { ...state.retiringIds, [action.agentId]: true };
      if (action.agentId in state.exitedAgents) {
        const nextExited = { ...state.exitedAgents };
        Reflect.deleteProperty(nextExited, action.agentId);
        Reflect.deleteProperty(nextRetiring, action.agentId);
        const nextSelected =
          state.selectedAgentId === action.agentId
            ? (state.agents[0]?.id ?? null)
            : state.selectedAgentId;
        return {
          ...state,
          exitedAgents: nextExited,
          retiringIds: nextRetiring,
          selectedAgentId: nextSelected,
        };
      }
      return { ...state, retiringIds: nextRetiring };
    }
    case 'clearRetiring': {
      if (!(action.agentId in state.retiringIds)) return state;
      const nextRetiring = { ...state.retiringIds };
      Reflect.deleteProperty(nextRetiring, action.agentId);
      return { ...state, retiringIds: nextRetiring };
    }
    case 'clearDetachError': {
      if (!(action.agentId in state.detachErrors)) return state;
      const nextErr = { ...state.detachErrors };
      Reflect.deleteProperty(nextErr, action.agentId);
      return { ...state, detachErrors: nextErr };
    }
    case 'setDetachError':
      return {
        ...state,
        detachErrors: { ...state.detachErrors, [action.agentId]: action.error },
      };
    case 'hub':
      return reduceHubMessage(state, action.msg);
  }
}

function reduceHubMessage(state: CockpitState, msg: HubPushMessage): CockpitState {
  switch (msg.type) {
    case 'disconnected':
      return {
        ...state,
        hubConnected: false,
        tickerText: 'Hub disconnected — attempting reconnect…',
      };

    case 'snapshot': {
      const snap = msg.snapshot;
      const liveIds = new Set(snap.agents.map((a) => a.id));
      // Clear any exited cache entry if that agent ID has been respawned live
      const nextExited = { ...state.exitedAgents };
      const nextRetiring = { ...state.retiringIds };
      for (const id of liveIds) {
        if (id in nextExited) Reflect.deleteProperty(nextExited, id);
      }
      for (const id of Object.keys(nextRetiring)) {
        if (!liveIds.has(id)) Reflect.deleteProperty(nextRetiring, id);
      }
      const keepSelected =
        state.selectedAgentId &&
        (liveIds.has(state.selectedAgentId) || state.selectedAgentId in nextExited);
      const nextSwarmWorkers = snap.swarmWorkers ?? [];
      const keepSwarmSelected =
        state.selectedSwarmWorkerId !== null &&
        nextSwarmWorkers.some((w) => w.id === state.selectedSwarmWorkerId);
      return {
        ...state,
        hubConnected: true,
        hubHydrated: true,
        health: snap.health,
        defaultArgs: snap.defaultArgs ?? state.defaultArgs,
        agents: snap.agents,
        exitedAgents: nextExited,
        retiringIds: nextRetiring,
        unreadByAgent: snap.unreadByAgent,
        selectedAgentId: keepSelected ? state.selectedAgentId : (snap.agents[0]?.id ?? null),
        swarmWorkers: nextSwarmWorkers,
        selectedSwarmWorkerId: keepSwarmSelected ? state.selectedSwarmWorkerId : null,
        tickerText: `Synced with hub · ${snap.agents.length} live agent${snap.agents.length === 1 ? '' : 's'}`,
      };
    }

    case 'swarm.updated': {
      const nextWorkers = msg.workers;
      if (state.selectedSwarmWorkerId === null) {
        return {
          ...state,
          swarmWorkers: nextWorkers,
        };
      }
      const stillPresent = nextWorkers.some((w) => w.id === state.selectedSwarmWorkerId);
      if (stillPresent) {
        return {
          ...state,
          swarmWorkers: nextWorkers,
        };
      }
      const prevWorker = state.swarmWorkers.find((w) => w.id === state.selectedSwarmWorkerId);
      const parentLive =
        prevWorker !== undefined && state.agents.some((a) => a.id === prevWorker.parentAgentId);
      return {
        ...state,
        swarmWorkers: nextWorkers,
        selectedSwarmWorkerId: null,
        selectedAgentId: parentLive ? prevWorker.parentAgentId : state.selectedAgentId,
      };
    }

    case 'hub.health':
      return {
        ...state,
        hubConnected: true,
        health: msg.health,
        tickerText: msg.health.ptydConnected
          ? 'Hub and ptyd healthy'
          : 'Warning: ptyd is disconnected from hub',
      };

    case 'agent.updated': {
      const prev = state.agents.find((a) => a.id === msg.agent.id);
      const nextAgents = upsertById(state.agents, msg.agent);
      const nextExited = { ...state.exitedAgents };
      if (msg.agent.id in nextExited) Reflect.deleteProperty(nextExited, msg.agent.id);
      const nextDetachErr = { ...state.detachErrors };
      if (msg.agent.detached && msg.agent.id in nextDetachErr) {
        Reflect.deleteProperty(nextDetachErr, msg.agent.id);
      }
      const titleOnlyUpdate =
        prev !== undefined &&
        prev.state === msg.agent.state &&
        prev.detached === msg.agent.detached &&
        prev.seat === msg.agent.seat &&
        prev.activity === msg.agent.activity &&
        prev.sessionTitle !== msg.agent.sessionTitle;
      return {
        ...state,
        agents: nextAgents,
        exitedAgents: nextExited,
        detachErrors: nextDetachErr,
        selectedAgentId: state.selectedAgentId ?? msg.agent.id,
        tickerText: titleOnlyUpdate
          ? state.tickerText
          : `${msg.agent.name} (${msg.agent.engine}) → ${msg.agent.detached ? 'detached in Kitty' : msg.agent.state}`,
      };
    }

    case 'agent.exited': {
      const nextAgents = state.agents.filter((a) => a.id !== msg.agent.id);
      const wasRetiring = Boolean(state.retiringIds[msg.agent.id]);
      const nextRetiring = { ...state.retiringIds };
      Reflect.deleteProperty(nextRetiring, msg.agent.id);
      if (wasRetiring) {
        const nextExited = { ...state.exitedAgents };
        Reflect.deleteProperty(nextExited, msg.agent.id);
        const nextSelected =
          state.selectedAgentId === msg.agent.id
            ? (nextAgents[0]?.id ?? null)
            : state.selectedAgentId;
        return {
          ...state,
          agents: nextAgents,
          exitedAgents: nextExited,
          retiringIds: nextRetiring,
          selectedAgentId: nextSelected,
          tickerText: `${msg.agent.name} retired`,
        };
      }
      const codeLabel = msg.agent.exitCode !== null ? `code ${msg.agent.exitCode}` : 'exited';
      return {
        ...state,
        agents: nextAgents,
        exitedAgents: { ...state.exitedAgents, [msg.agent.id]: msg.agent },
        retiringIds: nextRetiring,
        tickerText: `${msg.agent.name} exited (${codeLabel})`,
      };
    }

    case 'agent.detach_error':
      return {
        ...state,
        detachErrors: { ...state.detachErrors, [msg.payload.agentId]: msg.payload.error },
        tickerText: `Detach failed for ${msg.payload.agentId}: ${msg.payload.error}`,
      };

    case 'mail.sent': {
      const m = msg.mail;
      const prevUnread = state.unreadByAgent[m.toId] ?? 0;
      const addsUnread = m.kind === 'mail' || m.kind === 'fyi';
      const mailEvent: MailVisualEvent = {
        seq: (state.lastMailEvent?.seq ?? 0) + 1,
        fromId: m.fromId,
        toId: m.toId,
        kind: m.kind,
      };
      const recentMailEvents = [...state.recentMailEvents, mailEvent].slice(
        -MAX_RECENT_MAIL_EVENTS,
      );
      return {
        ...state,
        unreadByAgent: addsUnread
          ? { ...state.unreadByAgent, [m.toId]: prevUnread + 1 }
          : state.unreadByAgent,
        lastMailEvent: mailEvent,
        recentMailEvents,
        tickerText: `Mail (${m.kind}) ${m.fromId} → ${m.toId}`,
      };
    }

    case 'mail.read': {
      const nextUnread = { ...state.unreadByAgent };
      nextUnread[msg.payload.agentId] = 0;
      return {
        ...state,
        unreadByAgent: nextUnread,
        tickerText: `${msg.payload.agentId} read ${msg.payload.count} mail${msg.payload.count === 1 ? '' : 's'}`,
      };
    }
  }
}
