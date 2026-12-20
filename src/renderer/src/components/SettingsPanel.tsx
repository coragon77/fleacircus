import '../design/settings-panel.css';

import { useEffect } from 'react';
import type { HarnessSettings } from '../state/settings.js';

export interface SettingsPanelProps {
  settings: HarnessSettings;
  onUpdateSettings: (patch: Partial<HarnessSettings>) => void;
  onClose: () => void;
}

export function SettingsPanel(props: SettingsPanelProps) {
  const { settings, onUpdateSettings, onClose } = props;

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented) return;
      if (document.querySelector('.modal-backdrop')) return;
      ev.preventDefault();
      ev.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return (
    <section className="settings-panel" aria-label="Settings">
      <div className="settings-header">
        <div className="settings-title-group">
          <span className="settings-title">SETTINGS</span>
          <span className="settings-subtitle">Harness preferences</span>
        </div>
        <button type="button" className="settings-close-btn" onClick={onClose}>
          Esc ✕
        </button>
      </div>

      <div className="settings-body">
        <div className="settings-card">
          <div className="settings-section-label">Office floor</div>
          <label className="settings-row" htmlFor="setting-full-swarm-viz">
            <span className="settings-copy">
              <span className="settings-name">Full swarm &amp; subagent visualisation</span>
              <span className="settings-desc">
                Show swarm worker and subagent drones with tether lines on the office floor. Swarm
                workers and subagents stay accessible in the Agent Bar when their parent agent or a
                drone is selected.
              </span>
              <span
                className={`settings-effect-pill ${settings.fullSwarmViz ? 'is-on' : 'is-off'}`}
              >
                {settings.fullSwarmViz ? 'Floor: drones & lines shown' : 'Floor: clean · bar only'}
              </span>
            </span>
            <span className="settings-switch">
              <input
                id="setting-full-swarm-viz"
                type="checkbox"
                role="switch"
                aria-checked={settings.fullSwarmViz}
                className="settings-switch-input"
                checked={settings.fullSwarmViz}
                onChange={(ev) => onUpdateSettings({ fullSwarmViz: ev.target.checked })}
              />
              <span className="settings-switch-track" aria-hidden="true">
                <span className="settings-switch-thumb" />
              </span>
            </span>
          </label>
        </div>
      </div>

      <div className="settings-footer">
        <span>Saved locally · applies instantly</span>
        <span>Floor &amp; Agent Bar stay live</span>
      </div>
    </section>
  );
}
