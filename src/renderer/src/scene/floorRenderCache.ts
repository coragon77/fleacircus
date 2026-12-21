export interface CachedSize {
  key: string;
  w: number;
  h: number;
}

export interface AppliedBoxStyle {
  display?: string;
  left?: string;
  top?: string;
  tailOffset: string;
}

export interface SizeTarget {
  textContent: string | null;
  className: string;
  offsetWidth: number;
  offsetHeight: number;
}

export interface StyleTarget {
  display: string;
  left: string;
  top: string;
  setProperty(name: string, value: string): void;
  removeProperty(name: string): void;
}

export interface BoxStylePatch {
  display?: string;
  left?: string;
  top?: string;
  tailOffset?: string;
}

export interface NightLightEntry {
  x: number;
  y: number;
  kind: 'work' | 'bg';
}

export interface TetherKeyEntry {
  sx: number;
  sy: number;
  ex: number;
  ey: number;
  emphasis: 'primary' | 'fanout' | 'dim';
}

export interface TetherAnchorKeyEntry {
  x: number;
  y: number;
  hasPrimary: boolean;
}

export interface SeatOccupancyAgent {
  id: string;
  seat: number;
  state: string;
}

export function computeSizeKey(el: Pick<SizeTarget, 'textContent' | 'className'>): string {
  return `${el.textContent ?? ''}|${el.className}`;
}

export function getCachedSize(
  cache: ReadonlyMap<string, CachedSize>,
  id: string,
  el: Pick<SizeTarget, 'textContent' | 'className'>,
): { w: number; h: number } | null {
  const cached = cache.get(id);
  if (!cached || cached.key !== computeSizeKey(el)) return null;
  return { w: cached.w, h: cached.h };
}

/**
 * Return cached DOM box dimensions when textContent + className are unchanged, otherwise measure
 * once. Zero measurements (e.g., hidden ancestors) return fallbacks without poisoning the cache.
 */
export function measureCachedSize(
  cache: Map<string, CachedSize>,
  id: string,
  el: SizeTarget,
  fallbackW: number,
  fallbackH: number,
): { w: number; h: number } {
  const key = computeSizeKey(el);
  const cached = cache.get(id);
  if (cached && cached.key === key) {
    return { w: cached.w, h: cached.h };
  }
  const rawW = el.offsetWidth;
  const rawH = el.offsetHeight;
  if (rawW > 0 && rawH > 0) {
    cache.set(id, { key, w: rawW, h: rawH });
    return { w: rawW, h: rawH };
  }
  return { w: rawW || fallbackW, h: rawH || fallbackH };
}

export function createAppliedBoxStyle(): AppliedBoxStyle {
  return { tailOffset: '' };
}

/**
 * Apply only style properties that actually changed. `display`/`left`/`top` compare directly
 * against inline CSSOM values (no layout reflow, immune to React inline style re-writes), while
 * `--tail-offset` is tracked in `prev` because React never writes it.
 */
export function applyBoxStyle(
  style: StyleTarget,
  prev: AppliedBoxStyle,
  next: BoxStylePatch,
): boolean {
  let changed = false;
  if (next.display !== undefined) {
    if (style.display !== next.display) {
      style.display = next.display;
      changed = true;
    }
    prev.display = next.display;
  }
  if (next.left !== undefined) {
    if (style.left !== next.left) {
      style.left = next.left;
      changed = true;
    }
    prev.left = next.left;
  }
  if (next.top !== undefined) {
    if (style.top !== next.top) {
      style.top = next.top;
      changed = true;
    }
    prev.top = next.top;
  }
  if (next.tailOffset !== undefined && prev.tailOffset !== next.tailOffset) {
    if (next.tailOffset === '') {
      style.removeProperty('--tail-offset');
    } else {
      style.setProperty('--tail-offset', next.tailOffset);
    }
    prev.tailOffset = next.tailOffset;
    changed = true;
  }
  return changed;
}

export function computeNightLightsKey(
  isNight: boolean,
  entries: readonly NightLightEntry[],
): string {
  if (!isNight || entries.length === 0) return '';
  return entries.map((e) => `${e.x},${e.y},${e.kind}`).join(';');
}

export function computeTetherLayerKey(
  tethers: readonly TetherKeyEntry[],
  anchors: readonly TetherAnchorKeyEntry[],
): string {
  if (tethers.length === 0 && anchors.length === 0) return '';
  const tetherPart = tethers.map((t) => `${t.sx},${t.sy},${t.ex},${t.ey},${t.emphasis}`).join(';');
  const anchorPart = anchors.map((a) => `${a.x},${a.y},${a.hasPrimary ? 1 : 0}`).join(';');
  return `${tetherPart}|${anchorPart}`;
}

export function computeSeatOccupancyKey(
  agents: readonly SeatOccupancyAgent[],
  swarmSeatMap?: ReadonlyMap<string, number>,
): string {
  const occupantBySeat = new Map<number, string>();
  for (const a of agents) {
    if (a.state !== 'exited') occupantBySeat.set(a.seat, a.id);
  }
  const entries: Array<[number, string]> = [];
  for (const [seat, id] of occupantBySeat) {
    entries.push([seat, `${seat}:a:${id}`]);
  }
  if (swarmSeatMap) {
    const swarmBySeat = new Map<number, string>();
    for (const [workerId, seat] of swarmSeatMap) {
      if (!occupantBySeat.has(seat)) swarmBySeat.set(seat, workerId);
    }
    for (const [seat, workerId] of swarmBySeat) {
      entries.push([seat, `${seat}:s:${workerId}`]);
    }
  }
  entries.sort((a, b) => a[0] - b[0]);
  return entries.map((e) => e[1]).join('|');
}
