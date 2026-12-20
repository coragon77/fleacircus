import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classifyDroneGroup,
  formatDroneChipBadge,
  formatDroneStripHeader,
  formatDroneSummaryCount,
  getDroneCounts,
  getDronePlateTag,
  getDroneViewerMeta,
  getSiblingsAriaLabel,
  resolveEffectiveViewerTab,
} from '../src/renderer/src/components/droneLabels.js';
import type { SwarmWorkerRecord } from '../src/shared/types.js';

function makeWorker(overrides: Partial<SwarmWorkerRecord> = {}): SwarmWorkerRecord {
  return {
    id: 'w-1',
    kind: 'swarm',
    engine: 'agy',
    parentAgentId: 'dwight',
    name: 'Atlas',
    role: 'builder',
    model: 'gemini-3-flash',
    conversationId: 'conv-abcdef123456',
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

describe('droneLabels helpers', () => {
  it('classifies empty, swarm-only, subagent-only, and mixed groups', () => {
    assert.deepEqual(getDroneCounts([]), { total: 0, swarm: 0, subagent: 0, group: null });
    assert.equal(classifyDroneGroup([]), null);

    assert.deepEqual(getDroneCounts([makeWorker({ kind: 'swarm' })]), {
      total: 1,
      swarm: 1,
      subagent: 0,
      group: 'swarm',
    });
    assert.deepEqual(getDroneCounts([makeWorker({ kind: 'subagent' })]), {
      total: 1,
      swarm: 0,
      subagent: 1,
      group: 'subagent',
    });
    assert.deepEqual(
      getDroneCounts([
        makeWorker({ id: 'a', kind: 'swarm' }),
        makeWorker({ id: 'b', kind: 'subagent' }),
        makeWorker({ id: 'c', kind: 'subagent' }),
      ]),
      { total: 3, swarm: 1, subagent: 2, group: 'mixed' },
    );
  });

  it('returns SUB for subagent and SWARM for swarm floor nameplates', () => {
    assert.equal(getDronePlateTag('subagent'), 'SUB');
    assert.equal(getDronePlateTag('swarm'), 'SWARM');
  });

  it('formats topbar and ticker summary counts for empty, swarm, subagent, and mixed lists', () => {
    assert.equal(formatDroneSummaryCount([]), null);
    assert.equal(formatDroneSummaryCount([makeWorker({ kind: 'swarm' })]), '+ 1 swarm');
    assert.equal(
      formatDroneSummaryCount([
        makeWorker({ id: 'w-1', kind: 'swarm' }),
        makeWorker({ id: 'w-2', kind: 'swarm' }),
      ]),
      '+ 2 swarm',
    );
    assert.equal(formatDroneSummaryCount([makeWorker({ kind: 'subagent' })]), '+ 1 sub');
    assert.equal(
      formatDroneSummaryCount([
        makeWorker({ id: 'w-1', kind: 'subagent' }),
        makeWorker({ id: 'w-2', kind: 'subagent' }),
      ]),
      '+ 2 sub',
    );
    assert.equal(
      formatDroneSummaryCount([
        makeWorker({ id: 'w-1', kind: 'swarm' }),
        makeWorker({ id: 'w-2', kind: 'subagent' }),
        makeWorker({ id: 'w-3', kind: 'subagent' }),
      ]),
      '+ 3 drones',
    );
  });

  it('formats AgentBar parent chip badges for swarm, subagent, mixed, and overflow', () => {
    assert.equal(formatDroneChipBadge([]), null);

    assert.deepEqual(formatDroneChipBadge([makeWorker({ kind: 'swarm' })]), {
      label: '1 swarm',
      title: '1 swarm worker',
    });
    assert.deepEqual(
      formatDroneChipBadge(
        [makeWorker({ kind: 'swarm' }), makeWorker({ id: 'w-2', kind: 'swarm' })],
        2,
      ),
      {
        label: '2 swarm',
        title: '2 swarm workers (+2 unseated)',
      },
    );

    assert.deepEqual(formatDroneChipBadge([makeWorker({ kind: 'subagent' })]), {
      label: '1 sub',
      title: '1 subagent',
    });
    assert.deepEqual(
      formatDroneChipBadge(
        [makeWorker({ kind: 'subagent' }), makeWorker({ id: 'w-2', kind: 'subagent' })],
        1,
      ),
      {
        label: '2 sub',
        title: '2 subagents (+1 unseated)',
      },
    );

    assert.deepEqual(
      formatDroneChipBadge([
        makeWorker({ id: 'w-1', kind: 'swarm' }),
        makeWorker({ id: 'w-2', kind: 'subagent' }),
        makeWorker({ id: 'w-3', kind: 'subagent' }),
      ]),
      {
        label: '3 drones',
        title: '1 swarm, 2 subagents',
      },
    );
    assert.deepEqual(
      formatDroneChipBadge(
        [makeWorker({ id: 'w-1', kind: 'swarm' }), makeWorker({ id: 'w-2', kind: 'subagent' })],
        3,
      ),
      {
        label: '2 drones',
        title: '1 swarm, 1 subagent (+3 unseated)',
      },
    );
  });

  it('formats AgentBar sub-strip headers and aria labels for swarm, subagent, and mixed', () => {
    assert.equal(formatDroneStripHeader('Dwight', []), null);

    assert.deepEqual(formatDroneStripHeader('Dwight', [makeWorker({ kind: 'swarm' })]), {
      ariaLabel: "Dwight's swarm",
      headerLabel: "Dwight's swarm · 1 worker · read-only",
      group: 'swarm',
    });
    assert.deepEqual(
      formatDroneStripHeader(
        'Dwight',
        [makeWorker({ kind: 'subagent' }), makeWorker({ id: 'w-2', kind: 'subagent' })],
        1,
      ),
      {
        ariaLabel: "Dwight's subagents",
        headerLabel: "Dwight's subagents · 2 workers · read-only · +1 overflow",
        group: 'subagent',
      },
    );
    assert.deepEqual(
      formatDroneStripHeader('Dwight', [
        makeWorker({ id: 'w-1', kind: 'swarm' }),
        makeWorker({ id: 'w-2', kind: 'subagent' }),
      ]),
      {
        ariaLabel: "Dwight's drones",
        headerLabel: "Dwight's drones · 1 swarm, 1 sub · read-only",
        group: 'mixed',
      },
    );

    assert.equal(getSiblingsAriaLabel([makeWorker({ kind: 'swarm' })]), 'Sibling swarm workers');
    assert.equal(getSiblingsAriaLabel([makeWorker({ kind: 'subagent' })]), 'Sibling subagents');
    assert.equal(
      getSiblingsAriaLabel([
        makeWorker({ id: 'w-1', kind: 'swarm' }),
        makeWorker({ id: 'w-2', kind: 'subagent' }),
      ]),
      'Sibling drones',
    );
  });

  it('keeps viewer tab on transcript whenever hasBoard is false', () => {
    assert.equal(resolveEffectiveViewerTab('board', false), 'transcript');
    assert.equal(resolveEffectiveViewerTab('transcript', false), 'transcript');
    assert.equal(resolveEffectiveViewerTab('board', true), 'board');
    assert.equal(resolveEffectiveViewerTab('transcript', true), 'transcript');
  });

  it('builds swarm viewer meta with wake, workspace, and agy resume command', () => {
    const meta = getDroneViewerMeta(
      makeWorker({
        kind: 'swarm',
        engine: 'agy',
        name: 'Atlas',
        conversationId: 'conv-abcdef123456',
        workspaceMode: 'share',
        phase: 'running',
        wakeMode: 'auto',
      }),
      'Dwight',
      'Desk 3',
    );
    assert.equal(meta.isSubagent, false);
    assert.equal(meta.kindBadge, 'SWARM');
    assert.equal(
      meta.ribbonText,
      'SWARM WORKER · READ-ONLY · NO PTY · Managed by Dwight (agy swarm)',
    );
    assert.equal(meta.phaseBadge, 'running · wake:auto');
    assert.equal(meta.subLineText, 'Desk 3 · workspace: share · conv conv-abc…');
    assert.equal(meta.canCopyAgyResume, true);
    assert.equal(meta.resumeCommand, 'agy --resume conv-abcdef123456');
    assert.equal(meta.panelAriaLabel, 'Read-only swarm worker viewer for Atlas');
    assert.equal(meta.closeAriaLabel, 'Close swarm worker viewer');
    assert.equal(meta.tabsAriaLabel, 'Swarm worker views');
    assert.equal(meta.loadingLabel, 'Loading swarm worker transcript…');
    assert.equal(meta.unavailableError, 'Swarm worker detail is currently unavailable.');

    const noWake = getDroneViewerMeta(
      makeWorker({ kind: 'swarm', wakeMode: '  ', workspaceMode: null, conversationId: '' }),
      'Dwight',
      'Desk 4',
    );
    assert.equal(noWake.phaseBadge, 'running');
    assert.equal(noWake.subLineText, 'Desk 4 · workspace: inherit');
    assert.equal(noWake.canCopyAgyResume, false);
    assert.equal(noWake.resumeCommand, null);
  });

  it('builds subagent viewer meta cleanly for agy and claude subagents', () => {
    const agySub = getDroneViewerMeta(
      makeWorker({
        kind: 'subagent',
        engine: 'agy',
        name: 'Scout',
        conversationId: 'sub-987654321',
        workspaceMode: null,
        phase: 'working',
        wakeMode: 'auto',
      }),
      'Pam',
      'Desk 7',
    );
    assert.equal(agySub.isSubagent, true);
    assert.equal(agySub.kindBadge, 'SUBAGENT');
    assert.equal(
      agySub.ribbonText,
      'SUBAGENT · READ-ONLY · NO PTY · Spawned by Pam (agy subagent)',
    );
    assert.equal(agySub.phaseBadge, 'working');
    assert.equal(agySub.subLineText, 'Desk 7 · conv sub-9876…');
    assert.equal(agySub.canCopyAgyResume, true);
    assert.equal(agySub.resumeCommand, 'agy --resume sub-987654321');
    assert.equal(agySub.panelAriaLabel, 'Read-only subagent viewer for Scout');
    assert.equal(agySub.closeAriaLabel, 'Close subagent viewer');
    assert.equal(agySub.tabsAriaLabel, 'Subagent views');
    assert.equal(agySub.loadingLabel, 'Loading subagent transcript…');
    assert.equal(agySub.unavailableError, 'Subagent detail is currently unavailable.');

    const claudeWorktreeSub = getDroneViewerMeta(
      makeWorker({
        kind: 'subagent',
        engine: 'claude',
        name: 'Reviewer',
        conversationId: 'claude-sub-1234',
        workspaceMode: 'worktree',
        phase: 'RUNNING',
        wakeMode: 'board',
        state: 'working',
      }),
      'Jim',
      'Desk 10',
    );
    assert.equal(
      claudeWorktreeSub.ribbonText,
      'SUBAGENT · READ-ONLY · NO PTY · Spawned by Jim (claude subagent)',
    );
    assert.equal(claudeWorktreeSub.phaseBadge, 'RUNNING');
    assert.equal(claudeWorktreeSub.subLineText, 'Desk 10 · workspace: worktree · agent claude-s…');
    assert.equal(claudeWorktreeSub.canCopyAgyResume, false);
    assert.equal(claudeWorktreeSub.resumeCommand, null);

    const claudeIdleSub = getDroneViewerMeta(
      makeWorker({
        kind: 'subagent',
        engine: 'claude',
        name: 'Teammate',
        conversationId: 'agt-42',
        workspaceMode: null,
        phase: 'IDLE',
        wakeMode: '',
        state: 'waiting',
      }),
      'Jim',
      'Desk 11',
    );
    assert.equal(claudeIdleSub.phaseBadge, 'IDLE');
    assert.equal(claudeIdleSub.subLineText, 'Desk 11 · agent agt-42');
    assert.equal(claudeIdleSub.canCopyAgyResume, false);
    assert.equal(claudeIdleSub.resumeCommand, null);

    // M4: Claude 2.1.334 resumable teammate ID `a<name>-<16hex>` formats hex suffix cleanly
    const claudeResumableTeammate = getDroneViewerMeta(
      makeWorker({
        kind: 'subagent',
        engine: 'claude',
        name: 'philosophy-b1-final',
        conversationId: 'aphilosophy-b1-final-ce069f63f69ad805',
        workspaceMode: 'worktree',
        phase: 'RUNNING',
        wakeMode: 'working',
        state: 'working',
      }),
      'Jim',
      'Desk 11',
    );
    assert.equal(
      claudeResumableTeammate.subLineText,
      'Desk 11 · workspace: worktree · agent ce069f63',
    );

    const claudeEmptyPhaseWaiting = getDroneViewerMeta(
      makeWorker({
        kind: 'subagent',
        engine: 'claude',
        name: 'Quiet',
        conversationId: '   ',
        workspaceMode: '   ',
        phase: '  ',
        state: 'waiting',
      }),
      'Jim',
      'Desk 12',
    );
    assert.equal(claudeEmptyPhaseWaiting.phaseBadge, 'IDLE');
    assert.equal(claudeEmptyPhaseWaiting.subLineText, 'Desk 12');

    const claudeEmptyPhaseWorking = getDroneViewerMeta(
      makeWorker({
        kind: 'subagent',
        engine: 'claude',
        name: 'Busy',
        conversationId: '',
        workspaceMode: null,
        phase: '',
        state: 'working',
      }),
      'Jim',
      'Desk 13',
    );
    assert.equal(claudeEmptyPhaseWorking.phaseBadge, 'RUNNING');
    assert.equal(claudeEmptyPhaseWorking.subLineText, 'Desk 13');

    const swarmEmptyPhaseWithWake = getDroneViewerMeta(
      makeWorker({
        kind: 'swarm',
        engine: 'agy',
        phase: '  ',
        wakeMode: 'auto',
        state: 'working',
      }),
      'Dwight',
      'Desk 5',
    );
    assert.equal(swarmEmptyPhaseWithWake.phaseBadge, 'RUNNING · wake:auto');

    const agyEmptyConv = getDroneViewerMeta(
      makeWorker({
        kind: 'subagent',
        engine: 'agy',
        name: 'Short',
        conversationId: '   ',
        workspaceMode: null,
      }),
      'Pam',
      'Desk 8',
    );
    assert.equal(agyEmptyConv.subLineText, 'Desk 8');
    assert.equal(agyEmptyConv.canCopyAgyResume, false);
    assert.equal(agyEmptyConv.resumeCommand, null);
  });
});
