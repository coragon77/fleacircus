import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TerminalModeTracker, normalizeSessionTitle } from '../src/ptyd/termModes.js';

describe('TerminalModeTracker', () => {
  it('returns byte-identical ring before any eviction wrap', () => {
    const t = new TerminalModeTracker();
    const ring = '\x1b[?1049h\x1b[>5uhello world';
    assert.equal(t.render(), '');
    assert.equal(t.partial, '');
    assert.equal(t.snapshot(ring), ring);
  });

  it('tracks dual main/alt Kitty stacks and renders main -> altScreen -> altStack -> DEC modes', () => {
    const t = new TerminalModeTracker();
    // Main pushes 1, enters ?1049h, alt pushes 5, enables ?2004h and ?25l, skips ?2026h
    t.feed('\x1b[>1u\x1b[?1049h\x1b[>5u\x1b[?2004h\x1b[?25l\x1b[?2026h');
    assert.equal(t.altScreen, 1049);
    assert.equal(t.render(), '\x1b[>1u\x1b[?1049h\x1b[>5u\x1b[?25l\x1b[?2004h');

    // Leaving alt screen restores main-only render without emitting ?1049l
    t.feed('\x1b[?1049l');
    assert.equal(t.altScreen, null);
    assert.equal(t.render(), '\x1b[>1u\x1b[?25l\x1b[?2004h');
  });

  it('tracks generic DEC private modes verbatim (h and l), multi-param CSI, and skips action modes', () => {
    const t = new TerminalModeTracker();
    t.feed('\x1b[?1000;1006;2004h\x1b[?25l\x1b[?5522h\x1b[?2031h');
    t.feed('\x1b[?3h\x1b[?6h\x1b[?1048h\x1b[?2026h');
    t.feed('\x1b[?1000l\x1b[?7h');
    assert.equal(
      t.render(),
      '\x1b[?7h\x1b[?25l\x1b[?1000l\x1b[?1006h\x1b[?2004h\x1b[?2031h\x1b[?5522h',
    );
  });

  it('handles Kitty push, pop, CSI = set/OR/AND on empty and non-empty stacks, and warns once on bit 8', () => {
    const warnings: number[] = [];
    const t = new TerminalModeTracker((flags) => warnings.push(flags));

    // CSI = on empty stack sets base; OR adds bit 4; AND NOT clears bit 1; pop clears base
    t.feed('\x1b[=1;1u');
    assert.equal(t.render(), '\x1b[>1u');
    t.feed('\x1b[=4;2u');
    assert.equal(t.render(), '\x1b[>5u');
    t.feed('\x1b[=1;3u');
    assert.equal(t.render(), '\x1b[>4u');
    t.feed('\x1b[<u');
    assert.equal(t.render(), '');

    // Push multiple, pop count=2, trigger bit 8 warning once
    t.feed('\x1b[>1u\x1b[>9u\x1b[>15u');
    assert.deepEqual(warnings, [9]);
    assert.equal(t.render(), '\x1b[>1u\x1b[>9u\x1b[>15u');
    t.feed('\x1b[<2u');
    assert.equal(t.render(), '\x1b[>1u');
  });

  it('distinguishes ESC c (full reset) from CSI ! p (DECSTR soft reset)', () => {
    const t = new TerminalModeTracker();
    t.feed('\x1b[?1049h\x1b[>5u\x1b[?2004h\x1b[?25l');

    // DECSTR clears DEC private modes but keeps altScreen and Kitty stacks
    t.feed('\x1b[!p');
    assert.equal(t.altScreen, 1049);
    assert.equal(t.render(), '\x1b[?1049h\x1b[>5u');

    // ESC c (RIS) clears everything
    t.feed('\x1bc');
    assert.equal(t.altScreen, null);
    assert.equal(t.render(), '');
  });

  it('produces identical state regardless of chunk split at every byte offset', () => {
    const stream =
      'intro\x1b]0;title\x1b\\\x1b[?1049h\x1b[>5u\x1b[?2004;1004h\x1b[?25lbody\x1b[>7u\x1b[<1u';
    const expected = '\x1b[?1049h\x1b[>5u\x1b[?25l\x1b[?1004h\x1b[?2004h';

    for (let cut = 0; cut <= stream.length; cut++) {
      const t = new TerminalModeTracker();
      t.feed(stream.slice(0, cut));
      t.feed(stream.slice(cut));
      assert.equal(t.render(), expected, `mismatch when split at offset ${cut}`);
      assert.equal(t.partial, '', `unexpected leftover partial at offset ${cut}`);
    }
  });

  it('reconstructs exact mode stream when ring eviction cuts mid-sequence at every offset', () => {
    const full = '\x1b[?2004h\x1b[?1049h\x1b[>5u\x1b[?25lVISIBLE_BODY';
    const expectedFinal = '\x1b[?1049h\x1b[>5u\x1b[?25l\x1b[?2004h';

    // Evict prefix [0..cut), keep tail [cut..end). Feeding snapshot(tail) to a pristine
    // receiver MUST yield the exact same terminal mode state as feeding `full` directly!
    for (let cut = 1; cut < full.length; cut++) {
      const evicted = new TerminalModeTracker();
      evicted.feed(full.slice(0, cut));
      const tail = full.slice(cut);
      const snap = evicted.snapshot(tail);

      const receiver = new TerminalModeTracker();
      receiver.feed(snap);
      assert.equal(
        receiver.render(),
        expectedFinal,
        `receiver state mismatch at eviction cut ${cut}`,
      );
      assert.ok(snap.endsWith(tail), `snapshot lost tail at cut ${cut}`);
      if (cut <= full.indexOf('VISIBLE_BODY')) {
        assert.ok(snap.endsWith('VISIBLE_BODY'), `snapshot lost tail body at cut ${cut}`);
      }
    }
  });

  it('handles omp-style transient ?1049h/?1049l cut in half across eviction boundary', () => {
    const full = '\x1b[?2004h\x1b[?1049hALT_FRAME\x1b[?1049lMAIN_AFTER';
    const cut = full.indexOf('ALT_FRAME') + 4; // cut while on alt screen, before ?1049l
    const evicted = new TerminalModeTracker();
    evicted.feed(full.slice(0, cut));
    const tail = full.slice(cut);

    // S0 is alt screen -> snapshot starts on alt screen, replays remaining alt bytes, then ?1049l exits
    assert.equal(evicted.altScreen, 1049);
    assert.equal(evicted.snapshot(tail), '\x1b[?1049h\x1b[?2004hFRAME\x1b[?1049lMAIN_AFTER');

    // On-demand "now" projection reflects the post-tail main screen
    const now = evicted.clone().feed(tail);
    assert.equal(now.altScreen, null);
    assert.equal(now.render(), '\x1b[?2004h');
  });

  it('aborts runaway partial CSI > 256 bytes cleanly and resumes parsing', () => {
    const t = new TerminalModeTracker();
    t.feed(`\x1b[${'0'.repeat(300)}h`);
    assert.equal(t.partial, '');
    assert.equal(t.render(), '');
    t.feed('\x1b[?2004h');
    assert.equal(t.render(), '\x1b[?2004h');
  });

  it('tracks OSC 0/2 window titles (BEL and ST), ignores other OSCs, and resets on empty title or RIS', () => {
    const t = new TerminalModeTracker();
    assert.equal(t.windowTitle, null);

    t.feed('\x1b]0;✦ Continue Customer Import Rulings (acme_tenant)\x07');
    assert.equal(t.windowTitle, '✦ Continue Customer Import Rulings (acme_tenant)');

    // Non-title OSCs (1=icon, 7=cwd, 52=clipboard) must not clobber windowTitle
    t.feed('\x1b]1;icon-only\x07\x1b]7;file:///opt/fleacircus\x1b\\\x1b]52;c;aGVsbG8=\x07');
    assert.equal(t.windowTitle, '✦ Continue Customer Import Rulings (acme_tenant)');

    // OSC 2 with ST terminator and internal semicolons + control chars stripped
    t.feed('\x1b]2;● Session; part 2\r\n\x1b\\');
    assert.equal(t.windowTitle, '● Session; part 2');

    // DECSTR soft reset keeps windowTitle; RIS (ESC c) clears it
    t.feed('\x1b[!p');
    assert.equal(t.windowTitle, '● Session; part 2');
    t.feed('\x1bc');
    assert.equal(t.windowTitle, null);

    // Empty OSC 2 clears previously tracked title
    t.feed('\x1b]2;Temporary\x07');
    assert.equal(t.windowTitle, 'Temporary');
    t.feed('\x1b]2;\x07');
    assert.equal(t.windowTitle, null);

    // Runaway OSC > 1024 bytes aborts cleanly without breaking subsequent sequences
    t.feed(`\x1b]52;c;${'A'.repeat(2000)}\x07\x1b]0;After Clipboard\x07\x1b[?2004h`);
    assert.equal(t.windowTitle, 'After Clipboard');
    assert.equal(t.render(), '\x1b[?2004h');
  });

  it('preserves OSC windowTitle across arbitrary chunk splits and eviction cuts (BEL and ST)', () => {
    const streams = [
      'pre\x1b]0;✦ Bruce (agy)\x07\x1b[?1049hBODY',
      'pre\x1b]2;● Bruce; ST\x1b\\\x1b[?1049hBODY',
    ];
    const expectedTitles = ['✦ Bruce (agy)', '● Bruce; ST'];

    for (let s = 0; s < streams.length; s++) {
      const full = streams[s] as string;
      const expectedTitle = expectedTitles[s] as string;
      for (let cut = 0; cut <= full.length; cut++) {
        const evicted = new TerminalModeTracker();
        evicted.feed(full.slice(0, cut));
        const tail = full.slice(cut);

        // On-demand clone+feed projection
        const now = evicted.clone().feed(tail);
        assert.equal(
          now.windowTitle,
          expectedTitle,
          `clone().feed() title mismatch at cut ${cut} for stream ${s}`,
        );
        assert.equal(now.altScreen, 1049);

        // Evicted snapshot reconstructs any mid-OSC prefix; once fully evicted, evicted.windowTitle holds it
        const snap = evicted.snapshot(tail);
        const receiver = new TerminalModeTracker();
        receiver.feed(snap);
        if (cut < full.indexOf('\x1b[?1049h')) {
          assert.equal(
            receiver.windowTitle,
            expectedTitle,
            `snapshot receiver lost mid-OSC title at cut ${cut} for stream ${s}`,
          );
        } else {
          assert.equal(
            evicted.windowTitle,
            expectedTitle,
            `evicted tracker lost completed OSC title at cut ${cut} for stream ${s}`,
          );
        }
      }
    }
  });

  it('normalizes OSC window titles into stable session names across CLI spinner glyphs', () => {
    assert.equal(normalizeSessionTitle(null), null);
    assert.equal(normalizeSessionTitle(''), null);
    assert.equal(normalizeSessionTitle('   '), null);
    assert.equal(normalizeSessionTitle('✳'), null);
    assert.equal(normalizeSessionTitle('⠋   '), null);

    // agy & claude leading status/spinner glyphs strip cleanly and collapse to one stable string
    assert.equal(
      normalizeSessionTitle('✦ Ticket 1042 Snapshot (acme_tenant)'),
      'Ticket 1042 Snapshot (acme_tenant)',
    );
    assert.equal(
      normalizeSessionTitle('◇ Ticket 1042 Snapshot (acme_tenant)'),
      'Ticket 1042 Snapshot (acme_tenant)',
    );
    assert.equal(normalizeSessionTitle('⠋ Fix auth bug'), 'Fix auth bug');
    assert.equal(normalizeSessionTitle('⠙ Fix auth bug'), 'Fix auth bug');
    assert.equal(normalizeSessionTitle('✳ Fix auth bug'), 'Fix auth bug');

    // Non-spinner prefixes (e.g. pi) and control-char sanitization stay intact
    assert.equal(
      normalizeSessionTitle('π - sprint-review - fleacircus'),
      'π - sprint-review - fleacircus',
    );
    assert.equal(normalizeSessionTitle('✦ Line1\r\nLine2'), 'Line1Line2');
  });
});
