import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyTurnEnd } from '../src/hub/turnClassifier.js';

describe('classifyTurnEnd (idle vs waiting)', () => {
  it('routes operator cancel to idle and abnormal errors to waiting regardless of text', () => {
    assert.equal(
      classifyTurnEnd({ lastText: 'Should I continue?', stopReason: 'cancelled' }),
      'idle',
    );
    assert.equal(classifyTurnEnd({ lastText: undefined, stopReason: 'cancelled' }), 'idle');
    assert.equal(classifyTurnEnd({ lastText: 'All done.', stopReason: 'error' }), 'waiting');
    assert.equal(classifyTurnEnd({ lastText: undefined, stopReason: 'error' }), 'waiting');
  });

  it('fails loud to waiting when no final text reached the hub', () => {
    assert.equal(classifyTurnEnd({}), 'waiting');
    assert.equal(classifyTurnEnd({ lastText: '' }), 'waiting');
    assert.equal(classifyTurnEnd({ lastText: '   \n\t  ' }), 'waiting');
    assert.equal(classifyTurnEnd({ lastText: null, stopReason: 'normal' }), 'waiting');
    assert.equal(
      classifyTurnEnd({ lastText: undefined, stopReason: 'normal', backgroundActive: false }),
      'waiting',
    );
  });

  it('routes silent turn_end with active background work to idle while keeping errors and questions waiting', () => {
    assert.equal(classifyTurnEnd({ backgroundActive: true }), 'idle');
    assert.equal(
      classifyTurnEnd({ lastText: undefined, stopReason: 'normal', backgroundActive: true }),
      'idle',
    );
    assert.equal(
      classifyTurnEnd({ lastText: '   \n  ', stopReason: 'normal', backgroundActive: true }),
      'idle',
    );
    assert.equal(
      classifyTurnEnd({ lastText: null, stopReason: 'normal', backgroundActive: true }),
      'idle',
    );
    assert.equal(
      classifyTurnEnd({ lastText: undefined, stopReason: 'error', backgroundActive: true }),
      'waiting',
    );
    assert.equal(
      classifyTurnEnd({
        lastText: 'Should I merge the passing branches now?',
        stopReason: 'normal',
        backgroundActive: true,
      }),
      'waiting',
    );
  });

  it('marks finished replies, peer-wait handoffs, and courtesy closers as idle', () => {
    for (const text of [
      'Done — pushed master and retired adam.',
      'Sounds good — enjoy testing it out, and ping me whenever you want to tweak the ! marks.',
      'Spawned adam on fable/xhigh; waiting for his reply.',
      'All 99 tests passed. Let me know if you need anything else.',
      'Fixed the URL parser at https://example.com/search?q=test&lang=de and committed.',
      'Here is the helper:\n```ts\nconst x = cond ? a : b;\n```\nCommitted on master.',
      'Used inline `foo ? bar : baz` for the fallback. Ready.',
      'First paragraph had a rhetorical question?\n\nSecond paragraph explains the fix.\n\nThird paragraph confirms everything is pushed.',
      // Simulated 2 KB tail cut landing inside a fenced code block (odd fence count)
      'const a = cond ? 1 : 2;\nconst b = flag ? x : y;\n```\nCommitted on master.',
    ]) {
      assert.equal(
        classifyTurnEnd({ lastText: text, stopReason: 'normal' }),
        'idle',
        `expected idle for: ${JSON.stringify(text)}`,
      );
    }
  });

  it('marks direct questions (even followed by a file-pointer block or loose bullet list) and English/German decision phrases as waiting', () => {
    for (const text of [
      'Ready for me to push to origin?',
      'Which approach do you prefer — Option 1 or Option 2?\n\nMockups are in /tmp/mockups/.',
      'Which approach should I take?\n\n- Option A: keep it simple\n\n- Option B: split tables\n\n- Option C: defer',
      'Should I stop the daemon first?"',
      'Soll ich den Server neustarten?“',
      'Soll ich weitermachen?»',
      "That's your call.",
      'Say if you want them removed.',
      'Once you have run the installer, say so.',
      'Say yes if you want me to proceed.',
      'Tell me which branch to target.',
      'Let me know which option you want.',
      'Let me know if you want me to push as well.',
      'I need your approval before touching production.',
      'Waiting for your go before editing.',
      'Gib Bescheid sobald der Key eingetragen ist.',
      'Gib mir Bescheid wenn es passt.',
      'Sag Bescheid wenn wir weiter machen sollen.',
      'Sag mir Bescheid bevor ich pushe.',
      'Das ist deine Entscheidung.',
      'Ich warte auf deine Freigabe.',
    ]) {
      assert.equal(
        classifyTurnEnd({ lastText: text, stopReason: 'normal' }),
        'waiting',
        `expected waiting for: ${JSON.stringify(text)}`,
      );
    }
  });
});
