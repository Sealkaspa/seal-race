/**
 * The player's audio settings: Master / Music / Sound effects volumes and
 * mute, remembered in localStorage ('sealRace.audio'). Mute stays in sync
 * with the store's `muted` flag (the M key and the old Sound switches).
 */
import { create } from 'zustand';
import { useUi } from '../store';

export interface AudioPrefs {
  /** 0..1 each. */
  master: number;
  music: number;
  sfx: number;
  muted: boolean;
}

const KEY = 'sealRace.audio';
const DEFAULTS: AudioPrefs = { master: 0.8, music: 0.6, sfx: 0.9, muted: false };

function load(): AudioPrefs {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : null;
    if (!raw) return { ...DEFAULTS };
    const p = JSON.parse(raw) as Partial<AudioPrefs>;
    const n = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : d);
    return { master: n(p.master, DEFAULTS.master), music: n(p.music, DEFAULTS.music), sfx: n(p.sfx, DEFAULTS.sfx), muted: p.muted === true };
  } catch {
    return { ...DEFAULTS };
  }
}

export const useAudioPrefs = create<AudioPrefs>(() => load());

let saveTimer: ReturnType<typeof setTimeout> | undefined;
export function setAudioPrefs(p: Partial<AudioPrefs>): void {
  useAudioPrefs.setState(p);
  if (p.muted !== undefined && useUi.getState().muted !== p.muted) useUi.setState({ muted: p.muted });
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { localStorage.setItem(KEY, JSON.stringify(useAudioPrefs.getState())); } catch { /* private mode */ }
  }, 250);
}

if (typeof window !== 'undefined') {
  // the remembered mute wins at start; afterwards the M key / switches drive it
  if (useAudioPrefs.getState().muted !== useUi.getState().muted) useUi.setState({ muted: useAudioPrefs.getState().muted });
  useUi.subscribe((s, prev) => { if (s.muted !== prev.muted && s.muted !== useAudioPrefs.getState().muted) setAudioPrefs({ muted: s.muted }); });
}
