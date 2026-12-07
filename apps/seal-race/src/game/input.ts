/**
 * Keyboard input. Key presses become sim Actions queued for the NEXT tick;
 * the loop drains the queue when it steps, so input timing is quantised to
 * ticks exactly as a server would see it (the client only ever sends actions).
 *
 * Every press carries its time (the event's timestamp, performance.now() base).
 * When a frame steps several ticks (the 30 fps mode steps 2), each tick takes
 * only the presses made before its own wall-clock boundary (game/loop.ts), so a
 * key lands on the same tick as at 60 fps. A networked race takes presses
 * straight from the key handler (`setInputSink`) and sends them at once.
 */
import type { Action } from './sim';
import { showFlash, useUi } from '../store';
import { getRunner, PLAYER_SEAT } from './loop';
import { spectateKey } from './spectate';
import { takeUpTo } from './inputTiming.ts';

interface Queued {
  a: Action;
  /** performance.now() time of the key event. */
  t: number;
}
const queue: Queued[] = [];

/** `?legacyinput=1`: the old behaviour (every key on the next tick, sent once per frame). For before/after measurements. */
export const LEGACY_INPUT = typeof location !== 'undefined' && new URLSearchParams(location.search).get('legacyinput') === '1';

/** A consumer that takes a press at once (the networked runner); returns true when it took it. */
export type InputSink = (a: Action, t: number) => boolean;
let sink: InputSink | null = null;
export function setInputSink(fn: InputSink | null): void {
  sink = fn;
}

/** Event time on the performance.now() clock (falls back to now). */
function stamp(e?: Event): number {
  const now = performance.now();
  const t = e?.timeStamp;
  return typeof t === 'number' && t > 0 && t <= now + 1 && t > now - 1000 ? t : now;
}

function push(a: Action, e?: Event): void {
  const t = stamp(e);
  if (!LEGACY_INPUT && sink && sink(a, t)) return;
  queue.push({ a, t });
}

const KEYMAP: Record<string, Action> = {
  ArrowLeft: 'left',
  KeyA: 'left',
  ArrowRight: 'right',
  KeyD: 'right',
  ArrowUp: 'boost',
  KeyW: 'boost',
  ArrowDown: 'dive',
  KeyS: 'dive',
  Space: 'hop',
};

/** E throws a held snowball (interaction pack). Mapped directly: reading the sim's
 *  ACTION_ORDER here at module load broke in the production bundle (import order). */
KEYMAP.KeyE = 'throw' as Action;

let trainHeld = false;

function onDown(e: KeyboardEvent): void {
  const ui = useUi.getState();
  // Space is a game key: never scroll the page or press a focused button
  if (e.code === 'Space') e.preventDefault();
  if (e.code === 'Escape') {
    if (ui.screen === 'race') ui.set({ menuOpen: !ui.menuOpen });
    return;
  }
  if (e.code === 'KeyM') { ui.set({ muted: !ui.muted }); return; }
  if (ui.screen !== 'race') return;
  if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') {
    if (!trainHeld) { trainHeld = true; push('train-on', e); }
    return;
  }
  const a = KEYMAP[e.code];
  if (!a) {
    // AFK or auto-driven: ANY key takes control back. A key with no action
    // sends a harmless Seal Train release, which the sim counts as "here" (NET)
    const me = getRunner()?.state.seals[PLAYER_SEAT];
    if (me && (me.afk || me.auto) && !e.repeat) push('train-off', e);
    return;
  }
  e.preventDefault();
  // one press = one action; OS key repeat must not spam lane changes or boosts
  if (e.repeat) return;
  // finished and spectating: ←/→ choose whom to watch (NET)
  if ((a === 'left' || a === 'right') && spectateKey(a === 'left' ? -1 : 1)) return;
  push(a, e);
}

function onUp(e: KeyboardEvent): void {
  if ((e.code === 'ShiftLeft' || e.code === 'ShiftRight') && trainHeld) {
    trainHeld = false;
    if (useUi.getState().screen === 'race') push('train-off', e);
  }
}

function onBlur(): void {
  // a released Shift we never saw (window lost focus) must not leave the train on
  if (trainHeld) { trainHeld = false; push('train-off'); }
}

export function installInput(): () => void {
  window.addEventListener('keydown', onDown);
  window.addEventListener('keyup', onUp);
  window.addEventListener('blur', onBlur);
  return () => {
    window.removeEventListener('keydown', onDown);
    window.removeEventListener('keyup', onUp);
    window.removeEventListener('blur', onBlur);
  };
}

/**
 * Take the queued actions (called once per sim tick). With `before`, only those pressed at or before
 * that time (performance.now() ms): the rest wait for a later tick.
 */
export function drainInput(before?: number): Action[] {
  if (before === undefined || LEGACY_INPUT) return queue.splice(0, queue.length).map((q) => q.a);
  return takeUpTo(queue, before).map((q) => q.a);
}

/** Like drainInput, with each press's time. */
export function drainTimed(): { a: Action; t: number }[] {
  return queue.splice(0, queue.length);
}

/** A new race: empty queue, no sink (a networked runner installs its own after this). */
export function clearInput(): void {
  queue.length = 0;
  sink = null;
}
