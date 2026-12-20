export const LS_HARNESS_SETTINGS = 'fleacircus.settings';

export interface HarnessSettings {
  fullSwarmViz: boolean;
}

export const DEFAULT_HARNESS_SETTINGS: Readonly<HarnessSettings> = {
  fullSwarmViz: false,
};

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    return typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function loadHarnessSettings(storage?: StorageLike | null): HarnessSettings {
  const store = resolveStorage(storage);
  if (!store) return { ...DEFAULT_HARNESS_SETTINGS };
  try {
    const raw = store.getItem(LS_HARNESS_SETTINGS);
    if (!raw) return { ...DEFAULT_HARNESS_SETTINGS };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_HARNESS_SETTINGS };
    }
    const rec = parsed as Record<string, unknown>;
    return {
      fullSwarmViz:
        typeof rec.fullSwarmViz === 'boolean'
          ? rec.fullSwarmViz
          : DEFAULT_HARNESS_SETTINGS.fullSwarmViz,
    };
  } catch {
    return { ...DEFAULT_HARNESS_SETTINGS };
  }
}

export function saveHarnessSettings(settings: HarnessSettings, storage?: StorageLike | null): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.setItem(LS_HARNESS_SETTINGS, JSON.stringify(settings));
  } catch {
    /* ignore quota or privacy-mode storage errors */
  }
}

export function resolveSwarmDeskLabel(
  fullSwarmViz: boolean,
  seat: number | undefined,
  desks?: readonly { seat: number; label: string }[],
): string {
  if (!fullSwarmViz) return 'Floor hidden';
  if (seat !== undefined) {
    return desks?.find((d) => d.seat === seat)?.label ?? desks?.[seat]?.label ?? `Seat ${seat}`;
  }
  return 'Unseated overflow';
}
