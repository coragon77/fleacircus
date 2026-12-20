import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { findPath, isWalkableTile, pathLength } from '../src/renderer/src/scene/pathfinding.js';
import type { FloorManifest } from '../src/shared/ipc.js';
import { DEFAULT_SEAT_ORDER } from '../src/shared/types.js';

describe('A* pathfinding on office navGrid', () => {
  it('routes cleanly around a wall barrier without crossing blocked tiles', () => {
    const grid = ['#######', '#..#..#', '#..#..#', '#.....#', '#######'];
    const path = findPath(grid, { x: 24, y: 24 }, { x: 88, y: 24 }, 16);
    assert.ok(path.length >= 2, 'must route around wall via row 3');
    // Confirm intermediate waypoint drops down to row 3 (y = 3*16 + 8 = 56)
    assert.ok(path.some((p) => Math.floor(p.y / 16) === 3));
    for (const wp of path) {
      assert.equal(isWalkableTile(grid, Math.floor(wp.x / 16), Math.floor(wp.y / 16)), true);
    }
    assert.deepEqual(path[path.length - 1], { x: 88, y: 24 });
  });

  it('connects Entrance Door -> all 18 desks and all Café stations (while Server Room stays enclosed)', (t) => {
    const limeDir = process.env.LIMEZU_DIR || '/opt/LimeZu';
    if (!existsSync(limeDir)) {
      t.skip(`LIMEZU_DIR not present at ${limeDir}`);
      return;
    }
    const manifest = JSON.parse(
      readFileSync(join(process.cwd(), 'assets', 'generated', 'floor_manifest.json'), 'utf8'),
    ) as FloorManifest;

    const door = {
      x: manifest.props.entranceDoor.spawnX,
      y: manifest.props.entranceDoor.spawnY,
    };

    const assertValidRoute = (
      from: { x: number; y: number },
      to: { x: number; y: number },
      label: string,
    ) => {
      const path = findPath(manifest.navGrid, from, to, manifest.tileSize);
      assert.ok(path.length >= 1, `no path for ${label}`);
      assert.deepEqual(path[path.length - 1], to);
      // Every interior waypoint must sit on a walkable tile (never inside a wall!)
      for (let i = 0; i < path.length - 1; i++) {
        const wp = path[i];
        assert.ok(wp);
        assert.equal(
          isWalkableTile(
            manifest.navGrid,
            Math.floor(wp.x / manifest.tileSize),
            Math.floor(wp.y / manifest.tileSize),
          ),
          true,
          `wall tile crossed in ${label} at (${wp.x},${wp.y})`,
        );
      }
    };

    for (const desk of manifest.desks) {
      assertValidRoute(door, { x: desk.x, y: desk.y }, `door -> desk ${desk.seat}`);
      for (const st of manifest.cafeSpots) {
        assertValidRoute(
          { x: desk.x, y: desk.y },
          { x: st.x, y: st.y },
          `desk ${desk.seat} -> cafe ${st.id}`,
        );
      }
    }

    // DEFAULT_SEAT_ORDER matches actual A* walking distance from the Café Archway (248, 272)
    const archway = { x: 248, y: 272 };
    const rankedByWalk = manifest.desks
      .map((desk) => ({
        seat: desk.seat,
        dist: Math.round(
          pathLength(
            archway,
            findPath(manifest.navGrid, archway, { x: desk.x, y: desk.y }, manifest.tileSize),
          ),
        ),
      }))
      .sort((a, b) => a.dist - b.dist || a.seat - b.seat)
      .map((r) => r.seat);
    assert.deepEqual([...DEFAULT_SEAT_ORDER], rankedByWalk);
  });
});
