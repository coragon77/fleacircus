#!/usr/bin/env node
/**
 * Guarantee Electron's chrome-sandbox has the SUID permissions Linux demands
 * when AppArmor restricts unprivileged user namespaces.
 *
 * Exported `checkStat({ uid, mode })` is the unit-test seam.
 */
const { existsSync, statSync } = require('node:fs');
const { join } = require('node:path');

function checkStat(stat) {
  const errs = [];
  if (stat.uid !== 0) errs.push(`owner must be root:root (found uid ${stat.uid})`);
  if ((stat.mode & 0o7777) !== 0o4755) {
    errs.push(`mode must be 4755 (found ${(stat.mode & 0o7777).toString(8)})`);
  }
  return { ok: errs.length === 0, errs };
}

if (require.main === module) {
  const target = join(__dirname, '..', 'node_modules', 'electron', 'dist', 'chrome-sandbox');
  const say = (msg) => console.log(`[ensure-sandbox-perms] ${msg}`);

  if (process.platform !== 'linux') process.exit(0);
  if (process.env.FLEACIRCUS_SKIP_SANDBOX_CHECK === '1') {
    say('WARNING: FLEACIRCUS_SKIP_SANDBOX_CHECK=1 — chrome-sandbox perms NOT verified');
    process.exit(0);
  }
  if (!existsSync(target)) process.exit(0);

  const { ok, errs } = checkStat(statSync(target));
  if (ok) {
    say('chrome-sandbox root:root 4755 ok');
    process.exit(0);
  }
  console.error(`[ensure-sandbox-perms] BROKEN chrome-sandbox perms: ${errs.join('; ')}`);
  console.error('[ensure-sandbox-perms] Fix it now (needs sudo), then re-run:');
  console.error(`  sudo chown root:root ${target}`);
  console.error(`  sudo chmod 4755 ${target}`);
  process.exit(1);
}

module.exports = { checkStat };
