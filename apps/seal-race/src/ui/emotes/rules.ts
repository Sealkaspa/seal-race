/**
 * The emote picker's rules, pure so the tests can drive them.
 *
 * Where: the lobby (and its podium view), the race's results screen, and in a race only once the player has crossed
 * the finish line. From the race countdown to the finish the picker, H and every emote key do nothing (↓ stays Dive).
 *
 * Keys (pickerKey):
 *   ↓          opens the picker (the last emote used selected); with it open, plays the selection and closes
 *   ← / →      move the selection (wraps round)
 *   Enter / Space  play the selection and close
 *   1 … N      play that slot at once, picker open or closed (N = the slots, at most 9); ↓ and the picker
 *              work as before, the numbers are an extra
 *   Esc        close without playing (so does PICKER_IDLE_MS with no key)
 *   H          the Heart at once (picker open or not)
 */
import { EMOTE_COIN, EMOTE_FISH, EMOTE_HEART } from '@kasseal/seal-race-net';
import type { EmoteId } from '@kasseal/seal-race-net';

/** The picker's slots, left to right. */
export const SLOTS: readonly EmoteId[] = [EMOTE_HEART, EMOTE_FISH, EMOTE_COIN];
export const EMOTE_NAMES: Readonly<Record<EmoteId, string>> = { 0: 'Heart', 1: 'Fish Snack', 2: 'Coin Flip' };
/** How many slots have a number key (1 … 9). */
export const HOTKEY_COUNT = Math.min(9, SLOTS.length);

/** The slot a number key plays (Digit1 / Numpad1 → 0, …), or -1: not a number key, or past the last slot. */
export function digitSlot(code: string): number {
  const m = /^(?:Digit|Numpad)([1-9])$/.exec(code);
  if (!m) return -1;
  const i = Number(m[1]) - 1;
  return i < HOTKEY_COUNT ? i : -1;
}

/**
 * A number key that would send an emote is ignored (passes through untouched) while: held down (auto-repeat: one
 * send per press, never a burst), typing in a text field (chat), or a dialog is open (the Shop's buy, a tip, the
 * wallet-switch overlay, Settings, Share …). Back-to-back presses stay allowed (no cooldown).
 */
export function hotkeyIgnored(k: { repeat: boolean; typing: boolean; dialog: boolean }): boolean {
  return k.repeat || k.typing || k.dialog;
}

/** The picker closes after this long with no key (ms). */
export const PICKER_IDLE_MS = 3000;

export interface EmotePlace {
  screen: 'start' | 'lobby' | 'race' | 'results';
  /** The lobby's phase (lobby/types LobbyPhase). */
  lobbyPhase: 'lobby' | 'countdown' | 'race' | 'post';
  /** A page over the lobby (Shop, Leaderboard) or the in-race menu is open. */
  covered: boolean;
  /** In a race: the player's own seal has crossed the finish line (spectators without a seal: false). */
  finished: boolean;
}

/** May the player emote here? */
export function emotesAllowed(p: EmotePlace): boolean {
  if (p.covered) return false;
  if (p.screen === 'lobby') return p.lobbyPhase === 'lobby' || p.lobbyPhase === 'post';
  if (p.screen === 'results') return true;
  if (p.screen === 'race') return p.finished;
  return false;
}

export interface PickerState {
  open: boolean;
  /** The selected slot (index into SLOTS). */
  sel: number;
}

export interface KeyResult {
  state: PickerState;
  /** Play this emote. */
  play: EmoteId | null;
  /** The picker used the key: nothing else may act on it (Dive, the lobby spin, the race menu, spectating). */
  used: boolean;
}

const MOD = { ctrl: false, meta: false, alt: false };

/**
 * One key press. `allowed`: emotesAllowed now; `last`: the slot the picker opens on (the last emote used).
 * Outside the allowed places every key passes through untouched (and an open picker closes).
 */
export function pickerKey(s: PickerState, code: string, allowed: boolean, last: number, mods: Partial<typeof MOD> = MOD): KeyResult {
  const pass = (state: PickerState = s): KeyResult => ({ state, play: null, used: false });
  if (!allowed) return pass(s.open ? { ...s, open: false } : s);
  if (mods.ctrl || mods.meta || mods.alt) return pass();
  const n = SLOTS.length;
  const playSlot = (i: number): KeyResult => ({ state: { open: false, sel: i }, play: SLOTS[i]!, used: true });
  if (code === 'KeyH') return { state: { ...s, open: false }, play: EMOTE_HEART, used: true };
  const digit = digitSlot(code);
  if (digit >= 0) return playSlot(digit);
  if (!s.open) {
    if (code === 'ArrowDown') return { state: { open: true, sel: clampSlot(last) }, play: null, used: true };
    return pass();
  }
  switch (code) {
    case 'ArrowLeft': return { state: { open: true, sel: (s.sel - 1 + n) % n }, play: null, used: true };
    case 'ArrowRight': return { state: { open: true, sel: (s.sel + 1) % n }, play: null, used: true };
    case 'ArrowDown':
    case 'Enter':
    case 'NumpadEnter':
    case 'Space': return playSlot(s.sel);
    case 'Escape': return { state: { ...s, open: false }, play: null, used: true };
    // the other keys a game or lobby uses while it is open: swallowed so ↑ / A / D / W / S do not act under it
    case 'ArrowUp': return { state: s, play: null, used: true };
    default: return pass();
  }
}

/** The slot of an emote id (the picker remembers the last one used). */
export function slotOf(e: EmoteId): number {
  return Math.max(0, SLOTS.indexOf(e));
}

/** A stored slot back into range (the middle slot when unknown). */
export function clampSlot(i: unknown): number {
  return typeof i === 'number' && Number.isInteger(i) && i >= 0 && i < SLOTS.length ? i : 1;
}
