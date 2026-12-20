export interface Point {
  x: number;
  y: number;
}

/** Total Euclidean polyline length along a sequence of waypoints starting from `start`. */
export function pathLength(start: Point, path: readonly Point[]): number {
  let total = 0;
  let prev = start;
  for (const pt of path) {
    total += Math.hypot(pt.x - prev.x, pt.y - prev.y);
    prev = pt;
  }
  return total;
}

const DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [0, -1],
  [-1, 0],
  [0, 1],
];

/** Return true if tile `(tx, ty)` is inside bounds and marked walkable (`.`). */
export function isWalkableTile(grid: readonly string[], tx: number, ty: number): boolean {
  const row = grid[ty];
  if (!row || tx < 0 || tx >= row.length) return false;
  return row[tx] === '.';
}

function nearestWalkable(
  grid: readonly string[],
  startTx: number,
  startTy: number,
): [number, number] | null {
  const h = grid.length;
  const w = grid[0]?.length ?? 0;
  const cx = Math.max(0, Math.min(w - 1, startTx));
  const cy = Math.max(0, Math.min(h - 1, startTy));
  if (isWalkableTile(grid, cx, cy)) return [cx, cy];

  const visited = new Set<number>([cy * w + cx]);
  const queue: Array<[number, number]> = [[cx, cy]];
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    if (!cur) break;
    for (const [dx, dy] of DIRS) {
      const nx = cur[0] + dx;
      const ny = cur[1] + dy;
      if (nx < 0 || nx >= w || ny < 0 || ny >= h) continue;
      const k = ny * w + nx;
      if (visited.has(k)) continue;
      if (isWalkableTile(grid, nx, ny)) return [nx, ny];
      visited.add(k);
      queue.push([nx, ny]);
    }
  }
  return null;
}

/**
 * Find a crisp 4-neighbor A* waypoint path between two native-pixel points on the
 * 31x27 office NavGrid. Applies a mild turn penalty so agents walk cleanly down aisles
 * instead of zig-zagging, simplifies collinear segments, and lands on exact `endPx`.
 */
export function findPath(
  grid: readonly string[],
  startPx: Point,
  endPx: Point,
  tileSize = 16,
): Point[] {
  const h = grid.length;
  const w = grid[0]?.length ?? 0;
  if (h === 0 || w === 0) return [{ ...endPx }];

  const sTile = nearestWalkable(
    grid,
    Math.floor(startPx.x / tileSize),
    Math.floor(startPx.y / tileSize),
  );
  const eTile = nearestWalkable(
    grid,
    Math.floor(endPx.x / tileSize),
    Math.floor(endPx.y / tileSize),
  );
  if (!sTile || !eTile) return [{ ...endPx }];
  if (sTile[0] === eTile[0] && sTile[1] === eTile[1]) {
    return [{ x: endPx.x, y: endPx.y }];
  }

  const key = (x: number, y: number) => y * w + x;
  const startKey = key(sTile[0], sTile[1]);
  const goalKey = key(eTile[0], eTile[1]);

  const gScore = new Map<number, number>([[startKey, 0]]);
  const fScore = new Map<number, number>([
    [startKey, Math.abs(eTile[0] - sTile[0]) + Math.abs(eTile[1] - sTile[1])],
  ]);
  const cameFrom = new Map<number, number>();
  const cameDir = new Map<number, number>();
  const open = new Set<number>([startKey]);
  const closed = new Set<number>();

  while (open.size > 0) {
    let bestKey = -1;
    let bestF = Number.POSITIVE_INFINITY;
    for (const k of open) {
      const f = fScore.get(k) ?? Number.POSITIVE_INFINITY;
      if (f < bestF) {
        bestF = f;
        bestKey = k;
      }
    }
    if (bestKey === -1) break;
    if (bestKey === goalKey) {
      const rawTiles: Array<[number, number]> = [];
      let cur: number | undefined = bestKey;
      while (cur !== undefined) {
        rawTiles.push([cur % w, Math.floor(cur / w)]);
        cur = cameFrom.get(cur);
      }
      rawTiles.reverse();
      // Simplify collinear interior tiles into clean corner waypoints
      const waypoints: Point[] = [];
      for (let i = 1; i < rawTiles.length; i++) {
        const prev = rawTiles[i - 1];
        const curr = rawTiles[i];
        const next = rawTiles[i + 1];
        if (!prev || !curr) continue;
        if (next) {
          const dx1 = curr[0] - prev[0];
          const dy1 = curr[1] - prev[1];
          const dx2 = next[0] - curr[0];
          const dy2 = next[1] - curr[1];
          if (dx1 === dx2 && dy1 === dy2) continue;
        }
        waypoints.push({
          x: curr[0] * tileSize + tileSize / 2,
          y: curr[1] * tileSize + tileSize / 2,
        });
      }
      // Replace final tile center with exact target pixel coordinate
      if (waypoints.length > 0) {
        waypoints[waypoints.length - 1] = { x: endPx.x, y: endPx.y };
      } else {
        waypoints.push({ x: endPx.x, y: endPx.y });
      }
      return waypoints;
    }

    open.delete(bestKey);
    closed.add(bestKey);
    const cx = bestKey % w;
    const cy = Math.floor(bestKey / w);
    const curG = gScore.get(bestKey) ?? 0;
    const prevDir = cameDir.get(bestKey);

    for (let dIdx = 0; dIdx < DIRS.length; dIdx++) {
      const dir = DIRS[dIdx];
      if (!dir) continue;
      const nx = cx + dir[0];
      const ny = cy + dir[1];
      if (!isWalkableTile(grid, nx, ny)) continue;
      const nk = key(nx, ny);
      if (closed.has(nk)) continue;
      const turnPenalty = prevDir !== undefined && prevDir !== dIdx ? 0.15 : 0;
      const tentativeG = curG + 1 + turnPenalty;
      if (tentativeG < (gScore.get(nk) ?? Number.POSITIVE_INFINITY)) {
        cameFrom.set(nk, bestKey);
        cameDir.set(nk, dIdx);
        gScore.set(nk, tentativeG);
        fScore.set(nk, tentativeG + Math.abs(eTile[0] - nx) + Math.abs(eTile[1] - ny));
        open.add(nk);
      }
    }
  }

  return [{ x: endPx.x, y: endPx.y }];
}
