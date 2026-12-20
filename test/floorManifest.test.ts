import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { FloorManifest } from '../src/shared/ipc.js';

function readPngDimensions(path: string): { width: number; height: number } {
  const buf = readFileSync(path);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `not a PNG: ${path}`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

describe('LimeZu floor assets & floor_manifest.json', () => {
  it('verifies 496x432 Day/Night maps, 18 unique desks, Server Room, and 18 character packs', (t) => {
    const limeDir = process.env.LIMEZU_DIR || '/opt/LimeZu';
    if (!existsSync(limeDir)) {
      t.skip(`LIMEZU_DIR not present at ${limeDir}; skipping paid asset check loudly`);
      return;
    }

    const genDir = join(process.cwd(), 'assets', 'generated');
    const manifestPath = join(genDir, 'floor_manifest.json');
    assert.equal(
      existsSync(manifestPath),
      true,
      'assets/generated/floor_manifest.json missing — run `npm run build:assets`',
    );

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as FloorManifest;
    assert.equal(manifest.tileSize, 16);
    assert.equal(manifest.nativeWidth, 496);
    assert.equal(manifest.nativeHeight, 432);

    // Day & Night base maps are exact 496x432 native 16px PNGs
    for (const key of ['day', 'night'] as const) {
      const p = join(genDir, manifest.maps[key]);
      assert.equal(existsSync(p), true, `missing map: ${p}`);
      assert.deepEqual(readPngDimensions(p), { width: 496, height: 432 });
    }

    // Exactly 18 unique desks 0..17 with no overlapping coordinates
    assert.equal(manifest.desks.length, 18);
    assert.deepEqual(
      manifest.desks.map((d) => d.seat),
      Array.from({ length: 18 }, (_, i) => i),
    );
    const coords = new Set<string>();
    for (const d of manifest.desks) {
      const key = `${d.x},${d.y}`;
      assert.equal(coords.has(key), false, `duplicate desk coord ${key} at seat ${d.seat}`);
      coords.add(key);
      assert.ok(d.x > 0 && d.x < 496 && d.y > 0 && d.y < 432, `seat ${d.seat} out of bounds`);
    }

    // All props & emotes exist
    for (const rel of [
      manifest.props.coffeeStatic.src,
      manifest.props.coffeeAnim.src,
      manifest.props.fridgeOpen.src,
      manifest.props.serverRack.src,
      manifest.props.kittyCat.src,
      manifest.props.entranceDoor.src,
      manifest.emotes.waiting,
      manifest.emotes.zzz,
    ]) {
      assert.equal(existsSync(join(genDir, rel)), true, `missing asset ${rel}`);
    }
    assert.ok(manifest.emotes.background, 'missing background emote spec in floor_manifest.json');
    const bgEmotePath = join(genDir, manifest.emotes.background.src);
    assert.equal(existsSync(bgEmotePath), true, `missing asset ${manifest.emotes.background.src}`);
    assert.equal(manifest.emotes.background.frameW, 18);
    assert.equal(manifest.emotes.background.frameH, 18);
    assert.equal(manifest.emotes.background.frames, 4);
    assert.deepEqual(readPngDimensions(bgEmotePath), { width: 72, height: 18 });

    // All three LED server racks have distinct animated strips and coordinates
    assert.ok(manifest.props.serverRacks, 'missing serverRacks in floor_manifest.json');
    assert.equal(manifest.props.serverRacks.length, 3);
    assert.deepEqual(
      manifest.props.serverRacks.map((r) => [r.x, r.y]),
      [
        [292, 188],
        [432, 188],
        [468, 188],
      ],
    );
    const rackSrcs = new Set<string>();
    const rackBytes = new Set<string>();
    for (const rack of manifest.props.serverRacks) {
      assert.equal(rackSrcs.has(rack.src), false, `duplicate server rack strip ${rack.src}`);
      rackSrcs.add(rack.src);
      const p = join(genDir, rack.src);
      assert.equal(existsSync(p), true, `missing server rack strip ${rack.src}`);
      assert.equal(rack.frameW, 16);
      assert.equal(rack.frameH, 48);
      assert.ok(rack.frames >= 3, `expected >= 3 frames for ${rack.src}`);
      assert.deepEqual(readPngDimensions(p), {
        width: rack.frameW * rack.frames,
        height: rack.frameH,
      });
      rackBytes.add(readFileSync(p).toString('base64'));
    }
    assert.equal(rackBytes.size, 3, 'expected three distinct server rack animation strips');

    // Occupied desk workstation kit overlays (48x47 day + emissive-screen night)
    assert.ok(manifest.props.deskKits, 'missing deskKits in floor_manifest.json');
    const deskKits = manifest.props.deskKits;
    assert.ok(Object.keys(deskKits).length >= 6, 'expected desk kit overlays for all setups');
    for (const [kitKey, spec] of Object.entries(deskKits)) {
      assert.equal(spec.w, 48, `unexpected width for desk kit ${kitKey}`);
      assert.equal(spec.h, 47, `unexpected height for desk kit ${kitKey}`);
      for (const variant of ['day', 'night'] as const) {
        const p = join(genDir, spec[variant]);
        assert.equal(existsSync(p), true, `missing desk kit ${kitKey} (${variant}): ${p}`);
        assert.deepEqual(readPngDimensions(p), { width: 48, height: 47 });
      }
    }
    for (const d of manifest.desks) {
      assert.ok(d.kit && deskKits[d.kit], `seat ${d.seat} missing valid desk kit`);
      assert.ok(
        typeof d.kitX === 'number' && d.kitX >= 0 && d.kitX + 48 <= 496,
        `seat ${d.seat} kitX out of bounds`,
      );
      assert.ok(
        typeof d.kitY === 'number' && d.kitY >= 0 && d.kitY + 47 <= 432,
        `seat ${d.seat} kitY out of bounds`,
      );
    }

    // 27x31 navGrid + typed café stations
    assert.equal(manifest.navGrid.length, 27);
    for (const row of manifest.navGrid) assert.equal(row.length, 31);
    assert.ok(manifest.cafeSpots.some((s) => s.kind === 'coffee'));
    assert.ok(manifest.cafeSpots.some((s) => s.kind === 'fridge'));
    assert.ok(manifest.cafeSpots.some((s) => s.kind === 'sofa'));

    // Exactly 18 verified characters, each with 112x32 7-pose strip, 384x32 walk strip, + 16x16 bust
    assert.equal(manifest.characters.length, 18);
    let maleCount = 0;
    let femaleCount = 0;
    for (const ch of manifest.characters) {
      assert.ok(ch.gender === 'm' || ch.gender === 'f', `invalid gender for ${ch.name}`);
      if (ch.gender === 'm') maleCount++;
      else femaleCount++;
      const posesPath = join(genDir, ch.poses);
      const walkPath = join(genDir, ch.walk);
      const bustPath = join(genDir, ch.bust);
      assert.equal(existsSync(posesPath), true, `missing poses for ${ch.name}`);
      assert.equal(existsSync(walkPath), true, `missing walk for ${ch.name}`);
      assert.equal(existsSync(bustPath), true, `missing bust for ${ch.name}`);
      assert.deepEqual(readPngDimensions(posesPath), { width: 112, height: 32 });
      assert.deepEqual(readPngDimensions(walkPath), { width: 384, height: 32 });
      assert.deepEqual(readPngDimensions(bustPath), { width: 16, height: 16 });
    }
    assert.equal(maleCount, 13);
    assert.equal(femaleCount, 5);
    assert.equal(manifest.characters.find((c) => c.name === 'Amelia')?.gender, 'f');
    assert.equal(manifest.characters.find((c) => c.name === 'Adam')?.gender, 'm');

    // Exactly 4 swarm robot strips (24x32 frames: 1 waiting + 8 working) + 16x16 icons
    assert.ok(manifest.drones, 'missing drones in floor_manifest.json');
    assert.equal(manifest.drones.length, 4);
    assert.deepEqual(
      manifest.drones.map((d) => d.index),
      [0, 1, 2, 3],
    );
    assert.deepEqual(
      manifest.drones.map((d) => d.id),
      ['drone_1', 'drone_2', 'drone_3', 'drone_4'],
    );
    // Only the Ticker (drone_3, clockwork wind-up) works standing on the floor
    assert.deepEqual(
      manifest.drones.map((d) => d.grounded),
      [false, false, true, false],
    );
    for (const d of manifest.drones) {
      const stripPath = join(genDir, d.strip);
      const iconPath = join(genDir, d.icon);
      assert.equal(existsSync(stripPath), true, `missing drone strip for ${d.id}: ${stripPath}`);
      assert.equal(existsSync(iconPath), true, `missing drone icon for ${d.id}: ${iconPath}`);
      assert.equal(d.frameW, 24);
      assert.equal(d.frameH, 32);
      assert.equal(d.frames, 9);
      assert.equal(d.landedFrame, 0);
      assert.deepEqual(d.hoverFrames, [1, 2, 3, 4, 5, 6, 7, 8]);
      assert.equal(d.durationMs, 110);
      assert.deepEqual(readPngDimensions(stripPath), { width: 216, height: 32 });
      assert.deepEqual(readPngDimensions(iconPath), { width: 16, height: 16 });
    }
  });
});
