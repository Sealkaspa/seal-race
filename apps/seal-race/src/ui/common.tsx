/** Small pieces shared by the title screen, the Esc menu and the results. */
import { useEffect } from 'react';
import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { blurActive, useUi } from '../store';
import { RULES, TICK_HZ } from '../game/sim';
import type { Quality } from '../store';
import { TIER_LABEL, dismissToast, setAdjustRes, setFrameRate, setQualitySetting, undoToast, useAutoQuality } from '../render/quality/auto';
import type { FrameRateSetting, QualitySetting } from '../render/quality/auto';
import { cappedFps } from '../render/quality/pacingModel.ts';
import { setAudioPrefs, useAudioPrefs } from '../audio/settings';
import type { AudioPrefs } from '../audio/settings';
import { setCameraPrefs, useCameraPrefs } from '../render/cameraPrefs';
import type { CameraDistance } from '../render/cameraPrefs';

/**
 * A button that never keeps keyboard focus: after a click the focus is
 * dropped, so Space/Enter in the race can never press it again.
 */
export function Btn({ onClick, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { children?: ReactNode }) {
  return (
    <button
      type="button"
      {...rest}
      onMouseDown={(e) => e.preventDefault() /* no focus on mouse press */}
      onClick={(e) => { onClick?.(e); blurActive(); }}
    >
      {children}
    </button>
  );
}

// ---- graphics settings: one component for the lobby settings, the title screen and the Esc menu ----

const GRAPHICS_OPTIONS: { value: QualitySetting; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'ultra', label: 'Ultra' },
];

const TIER_HINT: Record<Quality, string> = {
  low: 'Lightest. For older laptops and battery saving',
  medium: 'Balanced. No shadows or ice refraction',
  high: 'Full effects: shadows, refraction, reflections',
  ultra: 'Sharpest. Needs a strong graphics card',
};

const FRAME_OPTIONS: { value: FrameRateSetting; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: '60', label: '60' },
  { value: '30', label: '30' },
];

function GraphicsHint() {
  const a = useAutoQuality();
  if (a.pendingTier) return <span className="sub">Applies at the next race. Sharpness changes now.</span>;
  if (a.setting === 'auto') {
    if (a.source === 'url') return <span className="sub">Set by the page address (test)</span>;
    if (a.probing) return <span className="sub">Auto · testing this computer…</span>;
    if (a.tested) return <span className="sub">Auto · tested this computer: <b>{TIER_LABEL[a.tested]}</b></span>;
    return <span className="sub">Auto · using <b>{TIER_LABEL[a.tier]}</b> on this computer</span>;
  }
  return <span className="sub">{TIER_HINT[a.setting]}</span>;
}

function FrameRateHint() {
  const a = useAutoQuality();
  const hz = a.refreshHz ?? 60;
  const real = cappedFps(hz, 30);
  const odd = Math.abs(real - 30) > 0.5 ? ` (${Number.isInteger(real) ? real : real.toFixed(1)} on this display)` : '';
  if (a.frameRate === 'auto' && a.capped) return <span className="sub">Auto · 30 on this computer{odd}</span>;
  if (a.frameRate === '30') return <span className="sub">30 saves battery and helps older computers{odd}</span>;
  return <span className="sub">30 saves battery and helps older computers</span>;
}

const CAMERA_OPTIONS: { value: CameraDistance; label: string }[] = [
  { value: 'near', label: 'Near' },
  { value: 'default', label: 'Default' },
  { value: 'far', label: 'Far' },
];

/** Camera: chase distance, and camera motion (shake, roll into bends, the start flyover and the finish shot). */
function CameraSettings() {
  const distance = useCameraPrefs((s) => s.distance);
  const motion = useCameraPrefs((s) => s.motion);
  return (
    <>
      <div className="gfx-row">
        <span className="gfx-label">Camera</span>
        <div className="seg-ctl" role="radiogroup" aria-label="Camera distance">
          {CAMERA_OPTIONS.map((o) => (
            <Btn key={o.value} role="radio" aria-checked={distance === o.value} className={distance === o.value ? 'sel' : ''} onClick={() => setCameraPrefs({ distance: o.value })}>
              {o.label}
            </Btn>
          ))}
        </div>
        <span className="sub">How far behind your seal the camera rides</span>
      </div>
      <div className="setting-row">
        <span>Camera motion<span className="sub">Shake, lean in bends, the start flyover and the finish shot</span></span>
        <Switch label="Camera motion" on={motion === 'full'} onToggle={() => setCameraPrefs({ motion: motion === 'full' ? 'reduced' : 'full' })} />
      </div>
    </>
  );
}

/** The player's graphics choices. A tier pick pins the tier (Auto never changes it); Auto lets this computer decide. */
export function GraphicsSettings({ showFps = true }: { showFps?: boolean }) {
  const setting = useAutoQuality((s) => s.setting);
  const frameRate = useAutoQuality((s) => s.frameRate);
  const adjustRes = useAutoQuality((s) => s.adjustRes);
  const fpsOn = useUi((s) => s.showFps);
  const set = useUi((s) => s.set);
  return (
    <div className="gfx">
      <div className="gfx-row">
        <span className="gfx-label">Graphics</span>
        <div className="seg-ctl wide" role="radiogroup" aria-label="Graphics quality">
          {GRAPHICS_OPTIONS.map((o) => (
            <Btn key={o.value} role="radio" aria-checked={setting === o.value} className={setting === o.value ? 'sel' : ''} onClick={() => setQualitySetting(o.value)}>
              {o.label}
            </Btn>
          ))}
        </div>
        <GraphicsHint />
      </div>
      <div className="gfx-row">
        <span className="gfx-label">Frame rate</span>
        <div className="seg-ctl" role="radiogroup" aria-label="Frame rate">
          {FRAME_OPTIONS.map((o) => (
            <Btn key={o.value} role="radio" aria-checked={frameRate === o.value} className={frameRate === o.value ? 'sel' : ''} onClick={() => setFrameRate(o.value)}>
              {o.label}
            </Btn>
          ))}
        </div>
        <FrameRateHint />
      </div>
      <div className="setting-row">
        <span>Adjust resolution automatically<span className="sub">Keeps the race smooth by lowering sharpness for a moment</span></span>
        <Switch label="Adjust resolution automatically" on={adjustRes} onToggle={() => setAdjustRes(!adjustRes)} />
      </div>
      <CameraSettings />
      {showFps && (
        <div className="setting-row">
          <span>Show FPS</span>
          <Switch label="Show FPS" on={fpsOn} onToggle={() => set({ showFps: !fpsOn })} />
        </div>
      )}
    </div>
  );
}

// ---- audio settings: Master / Music / Sound effects, and mute (remembered) ----

function VolumeRow({ label, k, muted }: { label: string; k: 'master' | 'music' | 'sfx'; muted: boolean }) {
  const v = useAudioPrefs((s) => s[k]);
  const pct = Math.round(v * 100);
  return (
    <label className={`vol-row ${muted ? 'muted' : ''}`}>
      <span className="vol-label">{label}</span>
      <input
        type="range" min={0} max={100} step={1} value={pct} aria-label={`${label} volume`}
        style={{ ['--v' as string]: `${pct}%` }}
        onChange={(e) => setAudioPrefs({ [k]: Number(e.currentTarget.value) / 100 } as Partial<AudioPrefs>)}
        onPointerUp={(e) => e.currentTarget.blur()}
        onKeyDown={(e) => e.stopPropagation()}
      />
      <span className="vol-val">{pct}</span>
    </label>
  );
}

/** Sound: mute plus the three volume sliders (lobby settings and the Esc menu). */
export function AudioSettings() {
  const muted = useAudioPrefs((s) => s.muted);
  return (
    <div className="gfx audio-settings">
      <div className="setting-row">
        <span>Sound<span className="sub">M toggles mute</span></span>
        <Switch label="Sound" on={!muted} onToggle={() => setAudioPrefs({ muted: !muted })} />
      </div>
      <VolumeRow label="Master" k="master" muted={muted} />
      <VolumeRow label="Music" k="music" muted={muted} />
      <VolumeRow label="Effects" k="sfx" muted={muted} />
    </div>
  );
}

/** Kept for older call sites: the full graphics settings. */
export const QualityControl = GraphicsSettings;

/** The FPS readout (top corner): frames per second, and the render scale while the controller lowers it. */
export function FpsReadout() {
  const on = useUi((s) => s.showFps);
  const fps = useAutoQuality((s) => s.fps);
  const scale = useAutoQuality((s) => s.scale);
  const screen = useUi((s) => s.screen);
  if (!on) return null;
  const lowered = screen === 'race' && scale < 0.995;
  return (
    <div className="fps" title={lowered ? 'Sharpness is lowered while the frame rate needs it' : undefined} aria-live="off">
      {fps} FPS{lowered ? ` · ${Math.round(scale * 100)} %` : ''}
    </div>
  );
}

/** Auto's lobby message (a tier or frame-rate change), with Undo. */
export function QualityToastView() {
  const t = useAutoQuality((s) => s.toast);
  useEffect(() => {
    if (!t) return;
    const id = setTimeout(() => { if (useAutoQuality.getState().toast?.id === t.id) dismissToast(); }, 9000);
    return () => clearTimeout(id);
  }, [t]);
  if (!t) return null;
  return (
    <div key={t.id} className="glass quality-toast" role="status">
      <span>{t.text}{t.strong && <b>{t.strong}</b>}{t.after}</span>
      {t.undo && <Btn className="btn small" onClick={undoToast}>Undo</Btn>}
      <Btn className="icon-x" aria-label="Dismiss" onClick={dismissToast}>×</Btn>
    </div>
  );
}

export function Switch({ on, onToggle, label }: { on: boolean; onToggle: () => void; label: string }) {
  return <Btn role="switch" aria-checked={on} aria-label={label} className={`switch ${on ? 'on' : ''}`} onClick={onToggle} />;
}

const CONTROLS: { keys: string[]; alt?: string[]; name: string; what: string }[] = [
  { keys: ['←', '→'], alt: ['A', 'D'], name: 'Lane · Bump', what: 'move into a seal to shove it' },
  { keys: ['↑'], alt: ['W'], name: 'Boost', what: `spends 1 of ${RULES.CHARGES_MAX} charges for ${Math.round(RULES.BOOST_TICKS / TICK_HZ)} s` },
  { keys: ['↓'], alt: ['S'], name: 'Dive', what: 'at dive holes (Ice Canyon); just before landing off a ramp: stick it for extra speed' },
  { keys: ['←', '↑', '→', '↓'], name: 'Ramp tricks', what: 'in the air off a ramp: corkscrew, front flip, backflip (speed on landing)' },
  { keys: ['Space'], name: 'Hop', what: 'a short jump over gaps, blocks and seals (a moment to recharge). In the air off a ramp: a roll' },
  { keys: ['Shift'], name: 'Seal Train', what: 'hold behind a seal to draft' },
  { keys: ['E'], name: 'Snowball', what: 'grab one on the track, then throw it ahead' },
];

export function ControlsList({ compact = false }: { compact?: boolean }) {
  return (
    <div className="ctl-list">
      {CONTROLS.map((c) => (
        <div className="ctl" key={c.name}>
          <span className="keys-of">
            {c.keys.map((k) => <span key={k} className={`cap ${k.length > 2 ? 'wide' : ''}`}>{k}</span>)}
            {!compact && c.alt && <><i>/</i>{c.alt.map((k) => <span key={k} className="cap">{k}</span>)}</>}
          </span>
          <span className="what"><b>{c.name}</b>{!compact && <span> · {c.what}</span>}</span>
        </div>
      ))}
    </div>
  );
}

/** Round seal face in the mascot's style (teal head, cream muzzle). */
export function SealAvatar({ size = 64, happy = false }: { size?: number; happy?: boolean }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} aria-hidden style={{ display: 'block', filter: 'drop-shadow(0 4px 6px rgba(4,14,22,0.35))' }}>
      <defs>
        <radialGradient id="sealHead" cx="0.38" cy="0.3" r="0.8">
          <stop offset="0" stopColor="#c9fff6" />
          <stop offset="0.4" stopColor="#7fd9cb" />
          <stop offset="1" stopColor="#3f9e91" />
        </radialGradient>
        <radialGradient id="sealMuzzle" cx="0.5" cy="0.35" r="0.7">
          <stop offset="0" stopColor="#fffdf5" />
          <stop offset="1" stopColor="#efe4cc" />
        </radialGradient>
      </defs>
      <circle cx="32" cy="33" r="27" fill="url(#sealHead)" />
      <ellipse cx="24" cy="15" rx="3" ry="1.6" fill="#3f9e91" opacity="0.5" />
      <ellipse cx="40" cy="15" rx="3" ry="1.6" fill="#3f9e91" opacity="0.5" />
      <ellipse cx="32" cy="43" rx="15" ry="11" fill="url(#sealMuzzle)" />
      {happy ? (
        <>
          <path d="M19 30 Q23 25.5 27 30" stroke="#0b1f2e" strokeWidth="2.6" fill="none" strokeLinecap="round" />
          <path d="M37 30 Q41 25.5 45 30" stroke="#0b1f2e" strokeWidth="2.6" fill="none" strokeLinecap="round" />
        </>
      ) : (
        <>
          <circle cx="23" cy="29" r="4.6" fill="#0b1f2e" />
          <circle cx="41" cy="29" r="4.6" fill="#0b1f2e" />
          <circle cx="21.6" cy="27.4" r="1.6" fill="#fff" />
          <circle cx="39.6" cy="27.4" r="1.6" fill="#fff" />
        </>
      )}
      <path d="M28.5 37 Q32 35.4 35.5 37 Q34.5 40.5 32 41 Q29.5 40.5 28.5 37 Z" fill="#1d3a4c" />
      <path d="M27 44.5 Q32 48 37 44.5" stroke="#1d3a4c" strokeWidth="1.6" fill="none" strokeLinecap="round" />
      <g stroke="#1d3a4c" strokeWidth="0.9" strokeLinecap="round" opacity="0.7">
        <path d="M24 41 L12 39" /><path d="M24 43 L12 44.5" /><path d="M40 41 L52 39" /><path d="M40 43 L52 44.5" />
      </g>
      <ellipse cx="22" cy="16" rx="9" ry="4" fill="#fff" opacity="0.28" transform="rotate(-20 22 16)" />
    </svg>
  );
}

export function Crown() {
  return (
    <svg className="crown" viewBox="0 0 48 34" aria-hidden>
      <defs>
        <linearGradient id="crownG" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff1cf" />
          <stop offset="0.5" stopColor="#ffc56b" />
          <stop offset="1" stopColor="#d18f2c" />
        </linearGradient>
      </defs>
      <path d="M5 27 L3 9 L14 18 L24 4 L34 18 L45 9 L43 27 Z" fill="url(#crownG)" stroke="#b97a1c" strokeWidth="1.2" strokeLinejoin="round" />
      <rect x="5" y="25.5" width="38" height="6" rx="3" fill="url(#crownG)" stroke="#b97a1c" strokeWidth="1.2" />
      <circle cx="3" cy="8" r="2.6" fill="#ffe2a8" /><circle cx="24" cy="3.4" r="2.8" fill="#ffe2a8" /><circle cx="45" cy="8" r="2.6" fill="#ffe2a8" />
      <path d="M24 15 L27 19 L24 23 L21 19 Z" fill="#7ff5e6" stroke="#2fb8a8" strokeWidth="0.8" />
      <circle cx="13" cy="28.5" r="1.4" fill="#7ff5e6" /><circle cx="35" cy="28.5" r="1.4" fill="#7ff5e6" />
    </svg>
  );
}
