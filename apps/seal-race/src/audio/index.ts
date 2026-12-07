/**
 * Seal Race audio: public API and the app-wide glue.
 *
 * - The context is created on the first key press / click / touch (browser
 *   autoplay rules) and the sounds are baked in a worker right after.
 * - Screen music: the lobby theme on the lobby and title screens, the race
 *   theme from GO (race.ts), the podium jingle on the results, then back to
 *   the lobby theme.
 * - Lobby UI: hover ticks and clicks on every button (one delegated
 *   listener), ready / unready, a seal joining, the race launching.
 *
 * For other code:
 *   playSound(id, opts?)             a sound at full level (ids: SOUND_IDS)
 *   playSoundAt(id, x, y, z, opts?)  a positional sound in the race world
 *   duckMusic('big' | 'small', holdS)
 *   <RaceAudio />                    mounted by the HUD; maps every race event
 */
import { useUi } from '../store';
import { engine } from './engine';
import type { PlayOpts } from './engine';
import type { SoundId } from './sounds.ts';
import { useAudioPrefs } from './settings';

export { RaceAudio } from './race';
import { racePerf } from './race';
export { SOUND_IDS } from './sounds.ts';
export type { SoundId } from './sounds.ts';
export { useAudioPrefs, setAudioPrefs } from './settings';
export { engine as audioEngine } from './engine';

export function playSound(id: SoundId, opts?: PlayOpts): boolean {
  return engine.play(id, opts);
}

export function playSoundAt(id: SoundId, x: number, y: number, z: number, opts?: PlayOpts): boolean {
  return engine.playAt(id, { x, y, z }, opts);
}

export function duckMusic(kind: 'big' | 'small', hold = 0.5): void {
  engine.duck(kind, hold);
}

/* ---------------- app-wide glue ---------------- */

function screenMusic(): void {
  if (!engine.ctx) return;
  const s = useUi.getState().screen;
  if (s === 'lobby' || s === 'start') engine.playSong('lobby', 1.5);
  else if (s === 'race') { if (engine.music?.song === 'lobby') engine.stopSong(0.8); }
}

let resultsTimer: ReturnType<typeof setTimeout> | undefined;
function onResults(): void {
  const rows = useUi.getState().results;
  const mine = rows.find((r) => r.isPlayer);
  engine.stopSong(0.6);
  clearTimeout(resultsTimer);
  if (mine?.dnf) {
    engine.play('whistle');
    setTimeout(() => engine.play('dnf'), 450);
    resultsTimer = setTimeout(() => { if (useUi.getState().screen === 'results') engine.playSong('lobby', 3); }, 3500);
  } else {
    setTimeout(() => engine.playSong('podium', 0.05), 250);
    resultsTimer = setTimeout(() => { if (useUi.getState().screen === 'results') engine.playSong('lobby', 3); }, 5500);
  }
}

let unlocked = false;
function unlock(): void {
  engine.unlock();
  if (!unlocked && engine.ctx) {
    unlocked = true;
    // the lobby sounds take ~100 ms to bake: start the music when they are in
    const wait = () => { if (engine.has('m-pluck-60') && engine.has('m-bell-84')) screenMusic(); else setTimeout(wait, 100); };
    wait();
  }
}

/** Buttons and other controls that get hover / click sounds. */
const CONTROL = 'button, [role="switch"], [role="radio"], a[href], input[type="range"], .clickable';
let hovered: Element | null = null;

function uiActive(): boolean {
  const s = useUi.getState();
  return s.screen !== 'race' || s.menuOpen;
}

if (typeof window !== 'undefined') {
  for (const ev of ['keydown', 'pointerdown', 'touchstart'] as const) window.addEventListener(ev, unlock, { capture: true, passive: true });
  // a tab coming back can leave the context suspended (Safari)
  document.addEventListener('visibilitychange', () => { if (!document.hidden && unlocked && !useAudioPrefs.getState().muted) engine.unlock(); });

  document.addEventListener('pointerover', (e) => {
    const el = (e.target as Element | null)?.closest?.(CONTROL) ?? null;
    if (el === hovered) return;
    hovered = el;
    if (!el || !uiActive() || (el as HTMLButtonElement).disabled) return;
    engine.play('ui-hover');
  }, { capture: true, passive: true });

  document.addEventListener('click', (e) => {
    const el = (e.target as Element | null)?.closest?.(CONTROL);
    if (!el || !uiActive() || (el as HTMLButtonElement).disabled || el.matches('input[type="range"]')) return;
    if (el.getAttribute('role') === 'switch') engine.play('ui-toggle', { variant: el.getAttribute('aria-checked') === 'true' ? 0 : 1, exact: true });
    else engine.play('ui-click');
  }, { capture: true, passive: true });

  useUi.subscribe((s, prev) => {
    if (s.screen !== prev.screen) {
      if (s.screen === 'race' && prev.screen !== 'race') engine.play('ui-start');
      if (s.screen === 'results') onResults();
      else screenMusic();
    }
  });

  // lobby moments: my ready toggle, a seal joining (loaded late: keeps the lobby/net modules out of this one's import graph)
  void import('../lobby/store').then(({ me, useLobby }) => {
    useLobby.subscribe((s, prev) => {
      const a = me(s), b = me(prev);
      if (a && b && a.ready !== b.ready) engine.play(a.ready ? 'ui-ready' : 'ui-unready');
      if (s.players.length > prev.players.length && prev.players.length > 0) engine.play('ui-join');
    });
  });

  (window as unknown as Record<string, unknown>).__audio = {
    stats: () => engine.stats(),
    play: (id: SoundId, o?: PlayOpts) => engine.play(id, o),
    engine,
    racePerf,
  };
}
