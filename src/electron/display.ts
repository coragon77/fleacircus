export interface DisplayLike {
  id: number;
  bounds: { x: number; y: number; width: number; height: number };
  workArea: { x: number; y: number; width: number; height: number };
  primary?: boolean;
}

/**
 * Pick the target display for the fleacircus cockpit:
 * 1. Prefer a non-primary 2560x1440 monitor (DP-5 dedicated second monitor).
 * 2. Next prefer any non-primary monitor large enough for exact 3x (>= 1504x1366).
 * 3. Otherwise fall back to the primary (or first) display.
 */
export function pickTargetDisplay(displays: readonly DisplayLike[]): DisplayLike | null {
  if (displays.length === 0) return null;
  const nonPrimary = displays.filter((d) => !d.primary);
  const exactSecond = nonPrimary.find((d) => d.bounds.width === 2560 && d.bounds.height === 1440);
  if (exactSecond) return exactSecond;
  const largeSecond = nonPrimary.find((d) => d.workArea.width >= 1504 && d.workArea.height >= 1366);
  if (largeSecond) return largeSecond;
  if (nonPrimary[0]) return nonPrimary[0];
  return displays.find((d) => d.primary) ?? displays[0] ?? null;
}
