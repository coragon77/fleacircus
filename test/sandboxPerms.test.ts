import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const require = createRequire(import.meta.url);
const { checkStat } = require(join(process.cwd(), 'scripts', 'ensure-sandbox-perms.cjs')) as {
  checkStat: (s: { uid: number; mode: number }) => { ok: boolean; errs: string[] };
};

describe('ensure-sandbox-perms checkStat', () => {
  it('accepts root:root 4755 and rejects non-root, non-SUID, or loose modes', () => {
    assert.deepEqual(checkStat({ uid: 0, mode: 0o104755 }), { ok: true, errs: [] });

    const nonRoot = checkStat({ uid: 1000, mode: 0o104755 });
    assert.equal(nonRoot.ok, false);
    assert.match(nonRoot.errs.join(' '), /root:root/);

    const noSuid = checkStat({ uid: 0, mode: 0o100755 });
    assert.equal(noSuid.ok, false);
    assert.match(noSuid.errs.join(' '), /4755/);

    const loose = checkStat({ uid: 0, mode: 0o104775 });
    assert.equal(loose.ok, false);
  });
});
