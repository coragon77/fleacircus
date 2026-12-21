import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type SkinDescriptor,
  assignSkinIndices,
  createInitialState,
  getRosterDisplayName,
  inferNameGender,
  parseExtraArgs,
  pickDefaultSkin,
  reduceCockpit,
  resolveInitialSpawnName,
  resolveNameOnAvatarPick,
  resolveVisibleSwarmParentId,
} from '../src/renderer/src/state/store.js';
import { DEFAULT_SKIN_ROSTER, pickAvailableCharacter } from '../src/shared/skins.js';
import type { AgentRecord, HubSnapshot, SwarmWorkerRecord } from '../src/shared/types.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'dwight',
    name: 'Dwight',
    engine: 'claude',
    cwd: '/tmp',
    seat: 0,
    state: 'working',
    atPrompt: false,
    detached: false,
    pid: 1234,
    createdAt: 1,
    updatedAt: 1,
    stateChangedAt: 1,
    waitingOn: [],
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<HubSnapshot> = {}): HubSnapshot {
  return {
    agents: [makeAgent()],
    unreadByAgent: {},
    health: {
      ok: true,
      pid: 99,
      ptydConnected: true,
      ptydVersion: 1,
      agentCount: 1,
      deskCapacity: 18,
    },
    ...overrides,
  };
}

function makeSwarmWorker(overrides: Partial<SwarmWorkerRecord> = {}): SwarmWorkerRecord {
  return {
    id: 'sw-1',
    kind: 'swarm',
    engine: 'agy',
    parentAgentId: 'dwight',
    name: 'Atlas',
    role: 'builder',
    model: 'gemini-3-flash',
    conversationId: 'conv-abcdef12',
    workspaceMode: 'inherit',
    phase: 'running',
    wakeMode: 'auto',
    state: 'working',
    activity: 'editing',
    droneIndex: 0,
    boardSeq: 1,
    hasBoard: true,
    updatedAt: 1,
    ...overrides,
  };
}

describe('Cockpit renderer store invariants', () => {
  it('assigns 18 distinct collision-free skins and keeps existing faces sticky when new agents arrive', () => {
    const ids = Array.from({ length: 18 }, (_, i) => `agent-${i}`);
    const map = assignSkinIndices(ids, 18);
    assert.equal(map.size, 18);
    assert.equal(new Set(map.values()).size, 18);

    // Sticky skin check: even with skinCount=2 (guaranteed hash collision!),
    // adding a lexically smaller id ('aaa') must NOT shift 'zzz' off its existing skin!
    const first = assignSkinIndices(['zzz'], 2);
    const zzzSkin = first.get('zzz');
    assert.ok(zzzSkin !== undefined);
    const second = assignSkinIndices(['aaa', 'zzz'], 2, first);
    assert.equal(second.get('zzz'), zzzSkin);
    assert.notEqual(second.get('aaa'), zzzSkin);
  });

  it('infers gender from common first names, assigns gender-matched skins, honors manual picks, and falls back when a gender pool is full', () => {
    assert.equal(inferNameGender('dwight'), 'm');
    assert.equal(inferNameGender('Dwight Schrute'), 'm');
    assert.equal(inferNameGender('stefan-2'), 'm');
    assert.equal(inferNameGender('angela'), 'f');
    assert.equal(inferNameGender('Pam Beesly'), 'f');
    assert.equal(inferNameGender('bot-1'), null);
    assert.equal(inferNameGender('alex'), null);
    assert.equal(inferNameGender('123'), null);

    // 4-character roster: 2 male (0, 1) and 2 female (2, 3)
    const roster: SkinDescriptor[] = [
      { index: 0, gender: 'm' },
      { index: 1, gender: 'm' },
      { index: 2, gender: 'f' },
      { index: 3, gender: 'f' },
    ];
    const byGender = assignSkinIndices(['dwight', 'angela'], roster);
    const dwightSkin = byGender.get('dwight');
    const angelaSkin = byGender.get('angela');
    assert.ok(
      dwightSkin === 0 || dwightSkin === 1,
      `expected male skin for dwight, got ${dwightSkin}`,
    );
    assert.ok(
      angelaSkin === 2 || angelaSkin === 3,
      `expected female skin for angela, got ${angelaSkin}`,
    );
    assert.equal(pickDefaultSkin('dwight', roster, new Set()), dwightSkin);

    // Explicit preferred skin overrides both default hash and previous sticky skin
    const overridden = assignSkinIndices(['dwight', 'angela'], roster, byGender, {
      dwight: dwightSkin === 0 ? 1 : 0,
    });
    assert.equal(overridden.get('dwight'), dwightSkin === 0 ? 1 : 0);
    assert.equal(overridden.get('angela'), angelaSkin);

    // Full-roster fallback: 3 female agents when only 2 female skins exist -> all 3 get unique skins
    const overflow = assignSkinIndices(['angela', 'pam', 'kelly'], roster);
    assert.equal(overflow.size, 3);
    assert.equal(new Set(overflow.values()).size, 3);

    // Authoritative DB-pinned skin takes strict priority over localStorage preferred, previous,
    // and hash probing even on a cold UI reload (previous=undefined, preferred=stale).
    const coldReload = assignSkinIndices(
      ['aaa', 'dwight', 'angela'],
      roster,
      undefined,
      { dwight: 0, aaa: 1 },
      { dwight: 1, angela: 3 },
    );
    assert.equal(coldReload.get('dwight'), 1);
    assert.equal(coldReload.get('angela'), 3);
    // 'aaa' had stale preferred=1, which is now owned by pinned dwight -> must not collide!
    assert.notEqual(coldReload.get('aaa'), 1);
    assert.notEqual(coldReload.get('aaa'), 3);
  });

  it('keeps DEFAULT_SKIN_ROSTER in sync with generated floor_manifest.json when built', () => {
    const manifestPath = join(REPO_ROOT, 'assets', 'generated', 'floor_manifest.json');
    if (!existsSync(manifestPath)) return;
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      characters: Array<{ index: number; gender: 'm' | 'f' }>;
    };
    assert.deepEqual(
      manifest.characters.map((c) => ({ index: c.index, gender: c.gender })),
      DEFAULT_SKIN_ROSTER.map(({ index, gender }) => ({ index, gender })),
    );
  });

  it('parses quoted and escaped extra CLI flags cleanly', () => {
    assert.deepEqual(parseExtraArgs(''), []);
    assert.deepEqual(
      parseExtraArgs('--permission-mode acceptEdits --append-system-prompt "be concise"'),
      ['--permission-mode', 'acceptEdits', '--append-system-prompt', 'be concise'],
    );
    assert.deepEqual(parseExtraArgs("--flag 'single quoted' --escaped\\ arg"), [
      '--flag',
      'single quoted',
      '--escaped arg',
    ]);
  });

  it('tracks waiting agents cleanly on snapshot and agent.updated without tabs', () => {
    let s = createInitialState('day');
    s = reduceCockpit(s, {
      type: 'hub',
      msg: {
        type: 'snapshot',
        snapshot: makeSnapshot({
          agents: [makeAgent({ state: 'waiting', atPrompt: true })],
        }),
      },
    });
    assert.equal(s.agents[0]?.state, 'waiting');
    assert.equal(s.agents[0]?.atPrompt, true);
  });

  it('retains exited agent read-only with exitCode until dismissed or respawned, and tracks detach errors', () => {
    let s = createInitialState('day');
    s = reduceCockpit(s, { type: 'hub', msg: { type: 'snapshot', snapshot: makeSnapshot() } });
    assert.equal(s.selectedAgentId, 'dwight');

    // Detach failure surfaces error
    s = reduceCockpit(s, {
      type: 'hub',
      msg: {
        type: 'agent.detach_error',
        payload: { agentId: 'dwight', error: 'kitty did not connect' },
      },
    });
    assert.equal(s.detachErrors.dwight, 'kitty did not connect');

    // Agent exits -> removed from live agents, retained in exitedAgents with exitCode!
    s = reduceCockpit(s, {
      type: 'hub',
      msg: {
        type: 'agent.exited',
        agent: { ...makeAgent({ state: 'exited' }), exitCode: 137, signal: 9 },
      },
    });
    assert.equal(s.agents.length, 0);
    assert.equal(s.exitedAgents.dwight?.exitCode, 137);
    assert.equal(s.selectedAgentId, 'dwight');

    // Dismissing clears read-only exited slot
    s = reduceCockpit(s, { type: 'dismissExited', agentId: 'dwight' });
    assert.equal(s.exitedAgents.dwight, undefined);
    assert.equal(s.selectedAgentId, null);
  });

  it('resynchronizes agents and unread mail cleanly across hub disconnect -> reconnect', () => {
    let s = createInitialState('night');
    assert.equal(s.hubHydrated, false);
    s = reduceCockpit(s, { type: 'hub', msg: { type: 'snapshot', snapshot: makeSnapshot() } });
    assert.equal(s.hubConnected, true);
    assert.equal(s.hubHydrated, true);

    s = reduceCockpit(s, { type: 'hub', msg: { type: 'disconnected' } });
    assert.equal(s.hubConnected, false);

    const newAgent = makeAgent({ id: 'pam', name: 'Pam', seat: 2 });
    s = reduceCockpit(s, {
      type: 'hub',
      msg: { type: 'snapshot', snapshot: makeSnapshot({ agents: [makeAgent(), newAgent] }) },
    });
    assert.equal(s.hubConnected, true);
    assert.deepEqual(
      s.agents.map((a) => a.id),
      ['dwight', 'pam'],
    );
  });

  it('auto-fills character name on portrait click when empty or previously auto-filled, without overwriting user input', () => {
    assert.equal(getRosterDisplayName(6, 'Conference_man'), 'Carl');
    assert.equal(getRosterDisplayName(7, 'Conference_woman'), 'Clara');
    assert.equal(getRosterDisplayName(12, 'Old_man_Josh'), 'Josh');
    assert.equal(getRosterDisplayName(13, 'Old_woman_Jenny'), 'Jenny');

    const first = resolveNameOnAvatarPick('', false, getRosterDisplayName(12, 'Old_man_Josh'));
    assert.deepEqual(first, { name: 'Josh', nameAutoFilled: true });

    const switched = resolveNameOnAvatarPick(first.name, first.nameAutoFilled, 'Lucy');
    assert.deepEqual(switched, { name: 'Lucy', nameAutoFilled: true });

    const ws = resolveNameOnAvatarPick('   ', false, 'Bruce');
    assert.deepEqual(ws, { name: 'Bruce', nameAutoFilled: true });

    const kept = resolveNameOnAvatarPick('Dwight', false, 'Bruce');
    assert.deepEqual(kept, { name: 'Dwight', nameAutoFilled: false });
  });

  it('pre-fills the first free roster character name on SpawnModal open and pairs with its avatar', () => {
    // Empty office -> first roster character (Adam), auto-filled so avatar clicks still update it
    const first = resolveInitialSpawnName(DEFAULT_SKIN_ROSTER, new Set(), new Set());
    assert.deepEqual(first, { name: 'Adam', nameAutoFilled: true });
    assert.equal(pickDefaultSkin(first.name, DEFAULT_SKIN_ROSTER, new Set()), 0);
    assert.deepEqual(resolveNameOnAvatarPick(first.name, first.nameAutoFilled, 'Lucy'), {
      name: 'Lucy',
      nameAutoFilled: true,
    });

    // Skips taken skins AND taken live IDs (even when a custom-named agent took a skin or vice versa)
    const next = resolveInitialSpawnName(DEFAULT_SKIN_ROSTER, new Set(['alex']), new Set([0, 2]));
    assert.deepEqual(next, { name: 'Ash', nameAutoFilled: true });
    assert.equal(pickDefaultSkin(next.name, DEFAULT_SKIN_ROSTER, new Set([0, 2])), 3);

    // Uses clean roster display name for raw manifest names like Conference_man -> Carl
    const rawRoster: SkinDescriptor[] = [{ index: 6, gender: 'm', name: 'Conference_man' }];
    assert.deepEqual(resolveInitialSpawnName(rawRoster, new Set(), new Set()), {
      name: 'Carl',
      nameAutoFilled: true,
    });

    // Returns empty when no character has both a free skin and free ID
    assert.deepEqual(resolveInitialSpawnName([], new Set(), new Set()), {
      name: '',
      nameAutoFilled: false,
    });
    assert.deepEqual(resolveInitialSpawnName(rawRoster, new Set(['carl']), new Set()), {
      name: '',
      nameAutoFilled: false,
    });
  });

  it('picks clean unused roster characters with matching skins and prefers direct roster-name skin matches', () => {
    // Direct roster-name match in pickDefaultSkin
    assert.equal(pickDefaultSkin('Lucy', DEFAULT_SKIN_ROSTER, new Set()), 10);
    assert.equal(pickDefaultSkin('Bob', DEFAULT_SKIN_ROSTER, new Set()), 4);
    assert.equal(pickDefaultSkin('Carl', DEFAULT_SKIN_ROSTER, new Set()), 6);
    assert.equal(pickDefaultSkin('Clara', DEFAULT_SKIN_ROSTER, new Set()), 7);

    // Auto-pick skips occupied ids and taken skins
    const picked1 = pickAvailableCharacter(new Set(['adam', 'alex']), new Set([0, 1, 2]));
    assert.equal(picked1?.name, 'Ash');
    assert.equal(picked1?.index, 3);

    // Explicit skin picks that skin's character name when unused
    const pickedExplicit = pickAvailableCharacter(new Set(['adam']), new Set([0]), 10);
    assert.equal(pickedExplicit?.name, 'Lucy');
    assert.equal(pickedExplicit?.index, 10);

    // All 18 roster names are unique single-word clean first names
    assert.equal(DEFAULT_SKIN_ROSTER.length, 18);
    const names = DEFAULT_SKIN_ROSTER.map((c) => c.name);
    assert.equal(new Set(names.map((n) => n.toLowerCase())).size, 18);
    for (const n of names) {
      assert.match(n, /^[A-Z][a-z]+$/, `expected clean single-word first name, got "${n}"`);
    }
  });

  it('auto-dismisses intentionally retired agents on exit while keeping unexpected crashes read-only', () => {
    const bruce = makeAgent({ id: 'bruce', name: 'Bruce', seat: 11 });
    const amelia = makeAgent({ id: 'amelia', name: 'Amelia', seat: 8, detached: true });
    let s = createInitialState('night');
    s = reduceCockpit(s, {
      type: 'hub',
      msg: { type: 'snapshot', snapshot: makeSnapshot({ agents: [amelia, bruce] }) },
    });
    s = reduceCockpit(s, { type: 'selectAgent', agentId: 'amelia' });
    assert.equal(s.selectedAgentId, 'amelia');

    // Intentional UI Retire marks retiring -> agent.exited skips exitedAgents and selects next live agent
    s = reduceCockpit(s, { type: 'markRetiring', agentId: 'amelia' });
    s = reduceCockpit(s, {
      type: 'hub',
      msg: {
        type: 'agent.exited',
        agent: { ...amelia, state: 'exited', exitCode: 0, signal: null },
      },
    });
    assert.equal(s.exitedAgents.amelia, undefined);
    assert.equal(s.selectedAgentId, 'bruce');
    assert.equal(s.agents.length, 1);

    // If kill failed and clearRetiring ran, a later unexpected crash is STILL preserved read-only
    s = reduceCockpit(s, { type: 'markRetiring', agentId: 'bruce' });
    s = reduceCockpit(s, { type: 'clearRetiring', agentId: 'bruce' });
    s = reduceCockpit(s, {
      type: 'hub',
      msg: {
        type: 'agent.exited',
        agent: { ...bruce, state: 'exited', exitCode: 1, signal: null },
      },
    });
    assert.equal(s.exitedAgents.bruce?.exitCode, 1);
    assert.equal(s.selectedAgentId, 'bruce');
  });

  it('updates sessionTitle on agent.updated without clobbering tickerText on title-only changes', () => {
    const carl = makeAgent({ id: 'carl', name: 'Carl', detached: true, state: 'idle' });
    let s = createInitialState('night');
    s = reduceCockpit(s, {
      type: 'hub',
      msg: { type: 'snapshot', snapshot: makeSnapshot({ agents: [carl] }) },
    });
    const prevTicker = s.tickerText;

    s = reduceCockpit(s, {
      type: 'hub',
      msg: {
        type: 'agent.updated',
        agent: { ...carl, sessionTitle: 'Ticket 1042 Snapshot (acme_tenant)' },
      },
    });
    assert.equal(s.agents[0]?.sessionTitle, 'Ticket 1042 Snapshot (acme_tenant)');
    assert.equal(s.tickerText, prevTicker);
  });

  it('tracks swarmWorkers across snapshot, swarm.updated, selection, and auto-dismisses killed workers back to parent', () => {
    const coord = makeAgent({ id: 'coord', name: 'Coord', engine: 'agy', seat: 8 });
    const other = makeAgent({ id: 'other', name: 'Other', engine: 'claude', seat: 11 });
    const workerA = makeSwarmWorker({ id: 'sw-a', parentAgentId: 'coord', name: 'Atlas' });
    const workerB = makeSwarmWorker({ id: 'sw-b', parentAgentId: 'coord', name: 'Nova' });

    let s = createInitialState('day');
    assert.deepEqual(s.swarmWorkers, []);
    assert.equal(s.selectedSwarmWorkerId, null);

    // Snapshot hydrates swarmWorkers
    s = reduceCockpit(s, {
      type: 'hub',
      msg: {
        type: 'snapshot',
        snapshot: makeSnapshot({ agents: [coord, other], swarmWorkers: [workerA, workerB] }),
      },
    });
    assert.deepEqual(
      s.swarmWorkers.map((w) => w.id),
      ['sw-a', 'sw-b'],
    );
    assert.equal(s.selectedSwarmWorkerId, null);

    // selectSwarmWorker opens worker viewer; selectAgent resets it to null
    s = reduceCockpit(s, { type: 'selectSwarmWorker', workerId: 'sw-a' });
    assert.equal(s.selectedSwarmWorkerId, 'sw-a');
    s = reduceCockpit(s, { type: 'selectAgent', agentId: 'other' });
    assert.equal(s.selectedAgentId, 'other');
    assert.equal(s.selectedSwarmWorkerId, null);

    // Selecting a worker whose entry vanishes on swarm.updated clears selection and jumps to live parent
    s = reduceCockpit(s, { type: 'selectSwarmWorker', workerId: 'sw-a' });
    s = reduceCockpit(s, {
      type: 'hub',
      msg: { type: 'swarm.updated', workers: [workerB] },
    });
    assert.equal(s.selectedSwarmWorkerId, null);
    assert.equal(s.selectedAgentId, 'coord');
    assert.deepEqual(
      s.swarmWorkers.map((w) => w.id),
      ['sw-b'],
    );

    // Snapshot without the selected worker clears selectedSwarmWorkerId
    s = reduceCockpit(s, { type: 'selectSwarmWorker', workerId: 'sw-b' });
    s = reduceCockpit(s, {
      type: 'hub',
      msg: {
        type: 'snapshot',
        snapshot: makeSnapshot({ agents: [coord, other] }),
      },
    });
    assert.deepEqual(s.swarmWorkers, []);
    assert.equal(s.selectedSwarmWorkerId, null);
  });

  it('resolves visible swarm strip parent only for selected coordinator or selected worker', () => {
    const pierWorkerA = makeSwarmWorker({ id: 'pier-1', parentAgentId: 'pier', name: 'Atlas' });
    const pierWorkerB = makeSwarmWorker({ id: 'pier-2', parentAgentId: 'pier', name: 'Nova' });
    const carlWorker = makeSwarmWorker({ id: 'carl-1', parentAgentId: 'carl', name: 'Echo' });
    const workers = [pierWorkerA, pierWorkerB, carlWorker];

    // Non-swarm agent selected while others have swarms -> hidden
    assert.equal(resolveVisibleSwarmParentId('roki', null, workers), null);

    // Coordinator selected with no worker selected -> shows that coordinator's swarm
    assert.equal(resolveVisibleSwarmParentId('pier', null, workers), 'pier');
    assert.equal(resolveVisibleSwarmParentId('carl', null, workers), 'carl');

    // Parallel swarms: switching back to a non-swarm agent hides the strip
    assert.equal(resolveVisibleSwarmParentId('roki', null, [pierWorkerA, carlWorker]), null);

    // Selected worker takes precedence over selectedAgentId (non-swarm or another coordinator)
    assert.equal(resolveVisibleSwarmParentId('roki', 'pier-1', workers), 'pier');
    assert.equal(resolveVisibleSwarmParentId('carl', 'pier-2', workers), 'pier');

    // Overlay open (both null) -> hidden
    assert.equal(resolveVisibleSwarmParentId(null, null, workers), null);

    // Stale selectedSwarmWorkerId falls back to selectedAgentId
    assert.equal(resolveVisibleSwarmParentId('pier', 'missing-worker', workers), 'pier');
    assert.equal(resolveVisibleSwarmParentId('roki', 'missing-worker', workers), null);
    assert.equal(resolveVisibleSwarmParentId(null, 'missing-worker', workers), null);
  });

  it('resolves visible strip parent across mixed swarm and subagent workers', () => {
    const subWorker = makeSwarmWorker({
      id: 'sub-1',
      kind: 'subagent',
      parentAgentId: 'pam',
      name: 'Scout',
      hasBoard: false,
      workspaceMode: null,
      wakeMode: '',
    });
    const swarmWorker = makeSwarmWorker({
      id: 'sw-1',
      kind: 'swarm',
      parentAgentId: 'dwight',
      name: 'Atlas',
    });
    const workers = [subWorker, swarmWorker];

    assert.equal(resolveVisibleSwarmParentId('pam', null, workers), 'pam');
    assert.equal(resolveVisibleSwarmParentId('dwight', 'sub-1', workers), 'pam');
    assert.equal(resolveVisibleSwarmParentId('jim', null, workers), null);
  });

  it('captures snapshot defaultArgs and preserves rapid simultaneous mail.sent events in a bounded queue', () => {
    let s = createInitialState('day');
    s = reduceCockpit(s, {
      type: 'hub',
      msg: {
        type: 'snapshot',
        snapshot: makeSnapshot({
          defaultArgs: {
            claude: ['--dangerously-skip-permissions'],
            vibe: ['--smart-approve'],
          },
        }),
      },
    });
    assert.deepEqual(s.defaultArgs, {
      claude: ['--dangerously-skip-permissions'],
      vibe: ['--smart-approve'],
    });

    // Two simultaneous mail.sent events (e.g. `mail --to molly,lucy`) must both remain queued
    s = reduceCockpit(s, {
      type: 'hub',
      msg: {
        type: 'mail.sent',
        mail: {
          id: 1,
          fromId: 'adam',
          toId: 'molly',
          kind: 'mail',
          body: 'hi',
          readAt: null,
          createdAt: 10,
        },
      },
    });
    s = reduceCockpit(s, {
      type: 'hub',
      msg: {
        type: 'mail.sent',
        mail: {
          id: 2,
          fromId: 'adam',
          toId: 'lucy',
          kind: 'mail',
          body: 'hi',
          readAt: null,
          createdAt: 10,
        },
      },
    });
    assert.equal(s.lastMailEvent?.seq, 2);
    assert.equal(s.lastMailEvent?.toId, 'lucy');
    assert.deepEqual(
      s.recentMailEvents.map((e) => ({ seq: e.seq, fromId: e.fromId, toId: e.toId })),
      [
        { seq: 1, fromId: 'adam', toId: 'molly' },
        { seq: 2, fromId: 'adam', toId: 'lucy' },
      ],
    );
  });
});
