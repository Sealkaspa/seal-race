/**
 * UI state (zustand). The 3-D scene does NOT render from this store every
 * frame: the race loop pushes a small HUD summary here a few times a second,
 * so React re-renders the DOM overlay without touching the canvas.
 */
import { create } from 'zustand';
import { CHARGES_START, COUNTDOWN_TICKS, SEATS, TICK_HZ } from './game/sim';
import type { TrackId } from './game/sim';

export type Screen = 'start' | 'lobby' | 'race' | 'results';
/** The effective graphics tier (render/look/profile.ts). Written only through look/quality.ts `setQualityTier`. */
export type Quality = 'low' | 'medium' | 'high' | 'ultra';
export type { TrackId };

/** Every playable track, in start-screen order. */
export const TRACK_IDS: readonly TrackId[] = ['glacier-run', 'ice-canyon'];

/** Display name of a track. */
export function trackNameOf(id: TrackId): string {
  return id === 'ice-canyon' ? 'Ice Canyon' : 'Glacier Run';
}

function initialTrack(): TrackId {
  // ?track=ice-canyon starts on that track (tests and screenshots)
  const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('track') : null;
  return (TRACK_IDS as readonly string[]).includes(q ?? '') ? (q as TrackId) : 'glacier-run';
}

export interface HudInfo {
  phase: 'countdown' | 'racing' | 'finished';
  /** Whole seconds left in the countdown (5..1), 0 once racing. */
  countdown: number;
  /** Seconds since GO. */
  timeS: number;
  place: number;
  total: number;
  progress: number;
  fish: number;
  /** Boost charges held, 0..RULES.CHARGES_MAX. */
  charges: number;
  /** Sub-units toward the next charge, 0..RULES.CHARGE_PARTS-1. */
  chargeProgress: number;
  /** Ticks left of the running boost (0 = none) and its length (ring fill = left / total). */
  boostTicksLeft: number;
  boostTicksTotal: number;
  boosting: boolean;
  /** Hop (Space) is ready: on the ground, off cooldown, not spinning. */
  hopReady: boolean;
  /** In the air off a ramp with no trick done yet (Space = trick). */
  airborne: boolean;
  /** Stick the landing: the last moment of air, the dive key not pressed yet. */
  landWindow: boolean;
  diveAvailable: boolean;
  trainAvailable: boolean;
  training: boolean;
  laneChanging: boolean;
  /** Place the local seal finished in, or 0. */
  finishedPlace: number;
  section: string;
  /** Display name of the track being raced (e.g. 'Glacier Run'). */
  trackName: string;
  // --- race ending (NET) ---
  /** The local seal finished and the race goes on: the camera follows another seal. */
  spectating: boolean;
  /** Display name of the seal being watched ('' when not spectating). */
  watching: string;
  /** Own finish time, seconds from GO (0 until finished). */
  finishTimeS: number;
  /** Seconds until the race ends by rule (finish window / hard cap), or -1 (no countdown yet). */
  raceEndsIn: number;
  /** Own seal flagged AFK (no input for RULES.AFK_IDLE_TICKS). */
  afk: boolean;
  /** Own seal is being auto-driven (AFK grace passed). */
  autoDriven: boolean;
}

/** One line of the live standings while spectating (NET). */
export interface StandingRow {
  seat: number;
  place: number;
  name: string;
  isPlayer: boolean;
  isBot: boolean;
  /** Finish time (s), or null while racing. */
  timeS: number | null;
  /** Metres to go while racing. */
  toGo: number;
  auto: boolean;
}

export interface ResultRow {
  seat: number;
  place: number;
  name: string;
  isBot: boolean;
  isPlayer: boolean;
  timeS: number | null;
  fish: number;
  /** Kaspa coins taken; absent in older result rows. */
  coins?: number;
  /** Did not finish (race ended by the finish window or the hard cap). */
  dnf?: boolean;
  /** Auto-driven for part of the race (AFK). */
  auto?: boolean;
  /** Race time (s) at each split checkpoint, null where not reached. */
  splits?: (number | null)[];
}

interface UiState {
  screen: Screen;
  menuOpen: boolean;
  quality: Quality;
  /** Track of the current/next race. Changing it rebuilds the scene (presets key on it). */
  track: TrackId;
  showFps: boolean;
  muted: boolean;
  fps: number;
  seed: number;
  /** Bumped to rebuild the race (new seed or restart). */
  raceKey: number;
  hud: HudInfo;
  results: ResultRow[];
  /** Live standings while spectating (NET), refreshed a few times a second. */
  standings: StandingRow[];
  /** Short centre-screen banner (hints). */
  flash: { text: string; kind: 'gold' | 'bad' | 'info'; id: number } | null;
  /** The game server runs another build than this page (NET): show the reload prompt. */
  updateRequired: boolean;
  set: (p: Partial<UiState>) => void;
}

export const initialHud: HudInfo = {
  phase: 'countdown', countdown: Math.ceil(COUNTDOWN_TICKS / TICK_HZ), timeS: 0, place: 1, total: SEATS, progress: 0, fish: 0,
  charges: CHARGES_START, chargeProgress: 0, boostTicksLeft: 0, boostTicksTotal: 0,
  boosting: false, hopReady: true, airborne: false, landWindow: false, diveAvailable: false, trainAvailable: false, training: false,
  laneChanging: false, finishedPlace: 0, section: 'start', trackName: 'Glacier Run',
  spectating: false, watching: '', finishTimeS: 0, raceEndsIn: -1, afk: false, autoDriven: false,
};

function newSeed(): number {
  // offline build: any integer seed is fine; online races get theirs from the server
  return (Date.now() ^ Math.floor(performance.now() * 1000)) & 0x7fffffff;
}

/** The tier forced by the ?quality= test flag, if any. */
export function urlQuality(): Quality | null {
  if (typeof location === 'undefined') return null;
  const v = new URLSearchParams(location.search).get('quality');
  return v === 'low' || v === 'medium' || v === 'high' || v === 'ultra' ? v : null;
}

export const useUi = create<UiState>((set) => ({
  // the game opens straight into the lobby; ?title=1 shows the old title screen (tests)
  screen: typeof location !== 'undefined' && new URLSearchParams(location.search).get('title') === '1' ? 'start' : 'lobby',
  menuOpen: false,
  // ?quality=low|medium|high|ultra forces a tier (tests); never remembered
  quality: urlQuality() ?? 'high',
  track: initialTrack(),
  showFps: false,
  muted: false,
  fps: 0,
  seed: newSeed(),
  raceKey: 0,
  hud: initialHud,
  results: [],
  standings: [],
  flash: null,
  updateRequired: false,
  set: (p) => set(p),
}));

let flashTimer: ReturnType<typeof setTimeout> | undefined;
export function showFlash(text: string, kind: 'gold' | 'bad' | 'info', ms = 1600): void {
  const id = Date.now();
  useUi.setState({ flash: { text, kind, id } });
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { if (useUi.getState().flash?.id === id) useUi.setState({ flash: null }); }, ms);
}

/** Buttons keep keyboard focus after a click; Space/Enter would then press them again. */
export function blurActive(): void {
  (document.activeElement as HTMLElement | null)?.blur?.();
}

export function startNewRace(sameSeed = false): void {
  blurActive();
  const s = useUi.getState();
  useUi.setState({
    seed: sameSeed ? s.seed : newSeed(),
    raceKey: s.raceKey + 1,
    hud: initialHud,
    results: [],
    flash: null,
    screen: 'race',
    menuOpen: false,
  });
}

/** Pick the track for the next race (start screen); rebuilds the scene behind the start screen. */
export function setTrack(track: TrackId): void {
  const s = useUi.getState();
  if (s.track === track) return;
  useUi.setState({ track, raceKey: s.raceKey + 1, hud: { ...initialHud, trackName: trackNameOf(track) }, results: [] });
}
