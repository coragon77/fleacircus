import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import type { FloorManifest, SpawnAgentParams } from '../../../shared/ipc.js';
import {
  type AgentRecord,
  BUILTIN_DEFAULT_ARGS,
  ENGINES,
  type Engine,
} from '../../../shared/types.js';
import {
  getRosterDisplayName,
  parseExtraArgs,
  pickDefaultSkin,
  resolveInitialSpawnName,
  resolveNameOnAvatarPick,
} from '../state/store.js';

interface SpawnModalProps {
  manifest: FloorManifest | null;
  agents: AgentRecord[];
  skinMap: ReadonlyMap<string, number>;
  initialSeat: number | null;
  defaultArgs?: Partial<Record<Engine, string[]>>;
  onPickDirectory: (defaultPath?: string) => Promise<string | null>;
  onSpawn: (params: SpawnAgentParams, skinIndex?: number) => Promise<void>;
  onClose: () => void;
}

const LS_LAST_ENGINE = 'fleacircus.lastEngine';
const LS_RECENT_CWDS = 'fleacircus.recentCwds';
const LS_EXTRA_ARGS_PREFIX = 'fleacircus.extraArgs.';

function slugifyPreview(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function loadRecentCwds(): string[] {
  try {
    const raw = localStorage.getItem(LS_RECENT_CWDS);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveRecentCwd(cwd: string): void {
  const next = [cwd, ...loadRecentCwds().filter((c) => c !== cwd)].slice(0, 5);
  try {
    localStorage.setItem(LS_RECENT_CWDS, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

export function SpawnModal(props: SpawnModalProps) {
  const { manifest, agents, skinMap, initialSeat, defaultArgs, onPickDirectory, onSpawn, onClose } =
    props;
  const savedEngine = (localStorage.getItem(LS_LAST_ENGINE) as Engine | null) ?? 'claude';
  const defaultEngine: Engine = ENGINES.includes(savedEngine) ? savedEngine : 'claude';
  const recentCwds = useMemo(() => loadRecentCwds(), []);

  const characters = manifest?.characters ?? [];
  const usedSkinOwner = useMemo(() => {
    const owners = new Map<number, string>();
    for (const ag of agents) {
      const idx = skinMap.get(ag.id);
      if (idx !== undefined) owners.set(idx, ag.name);
    }
    return owners;
  }, [agents, skinMap]);

  const usedSkins = useMemo(() => new Set(usedSkinOwner.keys()), [usedSkinOwner]);
  const liveIds = useMemo(() => new Set(agents.map((a) => a.id)), [agents]);

  const [{ name, nameAutoFilled }, setNameState] = useState(() =>
    resolveInitialSpawnName(characters, liveIds, usedSkins),
  );
  const nameTouchedRef = useRef(false);
  const [engine, setEngine] = useState<Engine>(defaultEngine);
  const [cwd, setCwd] = useState(recentCwds[0] ?? '/opt/fleacircus');
  const [extraArgsText, setExtraArgsText] = useState(
    () => localStorage.getItem(`${LS_EXTRA_ARGS_PREFIX}${defaultEngine}`) ?? '',
  );
  const [seat, setSeat] = useState<string>(initialSeat !== null ? String(initialSeat) : 'auto');
  const [manualSkin, setManualSkin] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    nameRef.current?.focus();
    nameRef.current?.select();
  }, []);

  useEffect(() => {
    if (nameTouchedRef.current || name || characters.length === 0) return;
    const next = resolveInitialSpawnName(characters, liveIds, usedSkins);
    if (!next.name) return;
    setNameState(next);
    requestAnimationFrame(() => {
      if (document.activeElement === nameRef.current) {
        nameRef.current?.select();
      }
    });
  }, [characters, liveIds, name, usedSkins]);

  const occupied = new Set(agents.map((a) => a.seat));
  const slug = slugifyPreview(name);
  const dupId = Boolean(slug && liveIds.has(slug));

  const autoSkin = useMemo(() => {
    if (characters.length === 0) return undefined;
    return pickDefaultSkin(slug || 'dwight', characters, usedSkins);
  }, [characters, slug, usedSkins]);

  const effectiveSkin = manualSkin !== null && !usedSkins.has(manualSkin) ? manualSkin : autoSkin;
  const activeChar =
    effectiveSkin !== undefined
      ? (characters.find((c) => c.index === effectiveSkin) ?? null)
      : null;

  const switchEngine = (next: Engine) => {
    setEngine(next);
    setExtraArgsText(localStorage.getItem(`${LS_EXTRA_ARGS_PREFIX}${next}`) ?? '');
  };

  const handlePickAvatar = (skinIndex: number, characterName: string) => {
    setManualSkin(skinIndex);
    setNameState((prev) => resolveNameOnAvatarPick(prev.name, prev.nameAutoFilled, characterName));
  };

  const handleBrowse = async () => {
    const picked = await onPickDirectory(cwd || undefined);
    if (picked) setCwd(picked);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !cwd.trim() || dupId) return;
    setBusy(true);
    setErr(null);
    try {
      localStorage.setItem(LS_LAST_ENGINE, engine);
      localStorage.setItem(`${LS_EXTRA_ARGS_PREFIX}${engine}`, extraArgsText.trim());
      saveRecentCwd(cwd.trim());
      const extraArgs = parseExtraArgs(extraArgsText);
      await onSpawn(
        {
          name: name.trim(),
          engine,
          cwd: cwd.trim(),
          seat: seat === 'auto' ? undefined : Number(seat),
          skin: effectiveSkin,
          extraArgs: extraArgs.length > 0 ? extraArgs : undefined,
        },
        effectiveSkin,
      );
      onClose();
    } catch (ex) {
      setErr(ex instanceof Error ? ex.message : String(ex));
    } finally {
      setBusy(false);
    }
  };

  const freeDesks = (manifest?.desks ?? []).filter((d) => !occupied.has(d.seat));
  const engineDefaults = defaultArgs?.[engine] ?? BUILTIN_DEFAULT_ARGS[engine];
  const defaultFlagsLabel = engineDefaults.join(' ');

  return (
    <dialog
      open
      className="modal-backdrop"
      style={{ border: 'none', width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none' }}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <form className="modal-box" onSubmit={handleSubmit}>
        <div className="modal-title">
          <span>HIRE AGENT</span>
          <button type="button" className="mini-btn" onClick={onClose}>
            ESC
          </button>
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="spawn-name">
            <span>Agent Name</span>
            <span style={{ color: dupId ? 'var(--coral)' : 'var(--muted)' }}>
              {dupId ? `id "${slug}" already running` : slug ? `id: ${slug}` : ''}
            </span>
          </label>
          <input
            ref={nameRef}
            id="spawn-name"
            className="fc-input"
            placeholder="Dwight"
            value={name}
            onChange={(e) => {
              nameTouchedRef.current = true;
              setNameState({ name: e.target.value, nameAutoFilled: false });
            }}
          />
        </div>

        {characters.length > 0 && (
          <div className="field-group">
            <div className="field-label">
              <span>
                Avatar
                {activeChar ? ` — ${getRosterDisplayName(activeChar.index, activeChar.name)}` : ''}
              </span>
              {manualSkin !== null ? (
                <button type="button" className="mini-btn" onClick={() => setManualSkin(null)}>
                  auto
                </button>
              ) : (
                <span style={{ color: 'var(--muted)' }}>auto by name</span>
              )}
            </div>
            <div className="avatar-grid">
              {characters.map((ch) => {
                const owner = usedSkinOwner.get(ch.index);
                const selected = effectiveSkin === ch.index;
                const label = getRosterDisplayName(ch.index, ch.name);
                return (
                  <button
                    key={ch.index}
                    type="button"
                    className={`avatar-cell${selected ? ' active' : ''}`}
                    disabled={owner !== undefined}
                    onClick={() => handlePickAvatar(ch.index, label)}
                    title={owner ? `${label} (in use by ${owner})` : label}
                    aria-label={owner ? `${label} in use by ${owner}` : `Pick avatar ${label}`}
                  >
                    <img className="px" src={`./${ch.bust}`} alt={label} />
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="field-group">
          <span className="field-label">Engine</span>
          <div className="engine-pills">
            {ENGINES.map((eng) => (
              <button
                key={eng}
                type="button"
                className={`engine-pill${engine === eng ? ' active' : ''}`}
                onClick={() => switchEngine(eng)}
              >
                {eng}
              </button>
            ))}
          </div>
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="spawn-cwd">
            <span>Working Directory</span>
          </label>
          <div className="cwd-row">
            <input
              id="spawn-cwd"
              className="fc-input"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
            />
            <button type="button" className="btn-sec" onClick={() => void handleBrowse()}>
              Browse…
            </button>
          </div>
          {recentCwds.length > 0 && (
            <div className="recent-chips">
              {recentCwds.map((dir) => (
                <button
                  key={dir}
                  type="button"
                  className="mini-btn"
                  onClick={() => setCwd(dir)}
                  title={dir}
                >
                  {dir.split('/').pop() || dir}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="spawn-extra">
            <span>Extra CLI Flags (remembered per engine)</span>
            <span
              style={{ color: 'var(--muted)' }}
              title="Applied automatically unless overridden by an explicit permission/approval flag"
            >
              {defaultFlagsLabel ? `default: ${defaultFlagsLabel}` : 'no defaults'}
            </span>
          </label>
          <input
            id="spawn-extra"
            className="fc-input"
            placeholder={defaultFlagsLabel || 'optional flags…'}
            value={extraArgsText}
            onChange={(e) => setExtraArgsText(e.target.value)}
          />
        </div>

        <div className="field-group">
          <label className="field-label" htmlFor="spawn-seat">
            <span>Desk ({freeDesks.length}/18 free)</span>
          </label>
          <select
            id="spawn-seat"
            className="fc-select"
            value={seat}
            onChange={(e) => setSeat(e.target.value)}
          >
            <option value="auto">Auto (next free desk)</option>
            {freeDesks.map((d) => (
              <option key={d.seat} value={String(d.seat)}>
                #{d.seat} — {d.label}
              </option>
            ))}
          </select>
        </div>

        {err && <div className="ask-error">{err}</div>}

        <div className="modal-footer">
          <button type="button" className="btn-sec" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn-accent"
            disabled={busy || !name.trim() || !cwd.trim() || dupId || freeDesks.length === 0}
          >
            {busy ? 'Hiring…' : 'Hire Agent'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
