/**
 * The emote picker: Heart, Fish Snack, Kaspa Coin Flip.
 *
 *   - Where (ui/emotes/rules.ts emotesAllowed): the lobby and its podium, the race's results screen, and in a race once
 *     the player has crossed the finish line. Never from the countdown to the finish.
 *   - Keys (rules.ts pickerKey): ↓ opens the picker above your seal; ← / → choose; ↓ / Enter / Space play; 1 / 2 / 3
 *     play that slot at once, picker open or not (not while typing, held, or under a dialog); Esc or 3 s idle close
 *     it; H throws the Heart at once. One capture-phase listener on the window,
 *     so a key the picker uses never reaches Dive, the lobby spin, spectating or the race menu.
 *   - In a room an emote is one network event (player id + emote id + server start time) that the server relays to
 *     everyone in it, the sender too; offline it plays at once. Every client plays it on that player's seal.
 *   - Back to back: a new emote starts at once, ending the one that plays (no queue, no cooldown); every
 *     client shows the newest one for that player. The server only drops a flood (about 3 a second, silent).
 *   - The picker opens on the last emote used (kept on this browser).
 *
 * The Heart is the lobby "Kaspa Love" throw: it is still delivered through lobby/love.ts (emitLove), so the lobby's
 * heart code is unchanged; Fish Snack and Coin Flip go to onEmote listeners (render/seal/emotes.ts).
 */
import { create } from 'zustand';
import { EMOTE_HEART, EMOTE_MS, isEmoteId } from '@kasseal/seal-race-net';
import type { EmoteId } from '@kasseal/seal-race-net';
import { useUi } from '../store';
import { net, serverNow, useNet } from '../net';
import { useLobby } from './store';
import { useIdLite } from '../identity/lite';
import { getRunner, PLAYER_SEAT } from '../game/loop';
import { TICK_HZ } from '@kasseal/seal-race-sim';
import { emitLove, typing } from './love';
import { FLAGS } from '../chain/flags';
import { ownSendBlocked, spendBlockNow, useChain } from '../chain/state';
import { PICKER_IDLE_MS, clampSlot, digitSlot, emotesAllowed, hotkeyIgnored, pickerKey, slotOf } from '../ui/emotes/rules';
import type { PickerState } from '../ui/emotes/rules';

/** The player id of an offline (no room) emote: your own seal (the same id as lobby/love.ts LOCAL_LOVE). */
export const LOCAL_EMOTE = 'local';

/** A started emote: who, which, and how far into it (s) it already is when it arrives (network delay). */
export interface EmoteEvent { from: string; e: EmoteId; offsetS: number }

const listeners = new Set<(ev: EmoteEvent) => void>();

/** Subscribe to emotes started in this room (every emote, the Heart too); a new one replaces that player's current one. */
export function onEmote(cb: (ev: EmoteEvent) => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/**
 * An emote arrived (from the server, or your own offline). `at`: the server time it started (null: now). It replaces
 * whatever that player's seal plays; the Heart also goes to the lobby's heart listeners (lobby/love.ts).
 */
export function emitEmote(from: string, e: number, at: number | null): boolean {
  if (!isEmoteId(e)) return false;
  const late = at === null ? 0 : Math.max(0, serverNow() - at);
  if (late >= EMOTE_MS[e]) return false; // long over (a slow socket): nothing to show
  const ev: EmoteEvent = { from, e, offsetS: late / 1000 };
  if (e === EMOTE_HEART) emitLove(from);
  for (const cb of listeners) cb(ev);
  return true;
}

/** No emote keys for this long after the player's own finish (2 s). */
const FINISH_GRACE_TICKS = 2 * TICK_HZ;

/** May the player emote right now (rules.ts emotesAllowed with the live state)? */
export function emoteAllowed(): boolean {
  const ui = useUi.getState();
  const runner = ui.screen === 'race' ? getRunner() : null;
  const me = runner?.state.seals[PLAYER_SEAT];
  const spectator = useNet.getState().race?.you === -1;
  return emotesAllowed({
    screen: ui.screen,
    lobbyPhase: useLobby.getState().phase,
    covered: ui.menuOpen || !!useIdLite.getState().panel,
    // a short grace after the line: a ↓ still held or pressed for a dive as the seal crosses must not open the picker
    // and play a paid emote (a testnet run)
    // hud.finishedPlace is reset at every race start: until this race's scene has made its runner, getRunner() is still the
    // last race's (finished) one, which showed the hint and allowed the keys at the next race's countdown
    finished: ui.hud.finishedPlace > 0 && !!me && !spectator && me.finishTick >= 0 && runner!.state.tick - me.finishTick >= FINISH_GRACE_TICKS,
  });
}

/** The player plays an emote (the picker, H, the heart hint): at once, replacing one that plays. False: not here. */
export function sendEmote(e: EmoteId): boolean {
  if (!emoteAllowed()) return false;
  // Race on Kaspa, signed in, in a room: an emote is a Kaspa transaction. Without a deposit that can pay one (or with
  // the wallet switched) nothing is sent: a note asks for the deposit (chain/state.ts spendBlock: the race start's rule)
  if (FLAGS.onChain && useChain.getState().owner && useNet.getState().room) {
    const block = spendBlockNow('emote');
    if (block) { ownSendBlocked('emote', block); return true; }
  }
  remember(e);
  if (useNet.getState().room) net.emote(e);
  else emitEmote(LOCAL_EMOTE, e, null);
  return true;
}

// ------------------------------------------------------------------ the picker

const LAST_KEY = 'sealRace.emote';
function lastSlot(): number {
  try { return clampSlot(Number(localStorage.getItem(LAST_KEY) ?? 1)); } catch { return 1; }
}
function remember(e: EmoteId): void {
  try { localStorage.setItem(LAST_KEY, String(slotOf(e))); } catch { /* private mode */ }
}

interface PickerStore extends PickerState {
  /** Bumped on every key the picker used (the idle timer restarts). */
  touched: number;
  /** The slot that just played (a short flash on it as the picker closes). */
  played: number;
}
export const usePicker = create<PickerStore>(() => ({ open: false, sel: 1, touched: 0, played: -1 }));

let idle: ReturnType<typeof setTimeout> | undefined;
function armIdle(): void {
  clearTimeout(idle);
  if (usePicker.getState().open) idle = setTimeout(() => usePicker.setState({ open: false }), PICKER_IDLE_MS);
}

/** Close the picker (a screen change, the mouse). */
export function closePicker(): void {
  clearTimeout(idle);
  if (usePicker.getState().open) usePicker.setState({ open: false });
}

/** Open it (the hint's button, for a mouse). */
export function openPicker(): void {
  if (!emoteAllowed()) return;
  openedAt = performance.now();
  usePicker.setState({ open: true, sel: lastSlot(), touched: performance.now() });
  armIdle();
}

/** Pick a slot with the mouse: play it. */
export function pickSlot(i: number): void {
  const r = pickerKey({ open: true, sel: i }, 'Enter', emoteAllowed(), lastSlot());
  apply(r.state, r.play);
}

function apply(state: PickerState, play: EmoteId | null): void {
  const was = usePicker.getState();
  if (state.open && !was.open) openedAt = performance.now();
  usePicker.setState({ ...state, touched: performance.now(), played: play !== null ? slotOf(play) : was.played });
  if (play !== null) sendEmote(play);
  armIdle();
}

/** ↓ plays the selected emote only this long after the picker opened (ms); Enter, Space and 1/2/3 play at once. */
const DOWN_PLAY_AFTER_MS = 600;
let openedAt = 0;

/** A dialog is open over the game (the Shop's buy, a tip, sign-in, Settings, Share, the wallet-switch overlay …). */
function dialogOpen(): boolean {
  return !!document.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"]');
}

function onKey(ev: KeyboardEvent): void {
  // the number keys (1 … N) send at once, picker open or not: never while held (auto-repeat), typing or under a dialog;
  // swallowed when ignored only if the picker would have taken them (an open picker), so nothing else acts under it
  if (digitSlot(ev.code) >= 0 && hotkeyIgnored({ repeat: ev.repeat, typing: typing(), dialog: dialogOpen() })) {
    if (ev.repeat && usePicker.getState().open && emoteAllowed() && !typing()) { ev.preventDefault(); ev.stopImmediatePropagation(); }
    return;
  }
  if (ev.repeat && ev.code !== 'ArrowLeft' && ev.code !== 'ArrowRight') {
    // a held key repeats nothing (only ←/→ may scroll), but a used key stays swallowed
    if (usePicker.getState().open || ev.code === 'KeyH') { if (emoteAllowed() && !typing()) { ev.preventDefault(); ev.stopImmediatePropagation(); } }
    return;
  }
  if (typing()) return;
  const s = usePicker.getState();
  // ↓ plays the selection only once the picker has been open a moment: quick repeated ↓ (a dive tapped at the finish)
  // opens it and stops there, never playing a paid emote by accident (a testnet run played 20 that way)
  if (s.open && ev.code === 'ArrowDown' && performance.now() - openedAt < DOWN_PLAY_AFTER_MS) {
    if (emoteAllowed()) { ev.preventDefault(); ev.stopImmediatePropagation(); }
    return;
  }
  const r = pickerKey(s, ev.code, emoteAllowed(), lastSlot(), { ctrl: ev.ctrlKey, meta: ev.metaKey, alt: ev.altKey });
  if (!r.used) {
    if (r.state.open !== s.open) closePicker();
    return;
  }
  ev.preventDefault();
  ev.stopImmediatePropagation();
  apply(r.state, r.play);
}

/** The picker's keys (once, for the page). Returns the uninstaller. */
export function installEmoteKeys(): () => void {
  window.addEventListener('keydown', onKey, { capture: true });
  // leaving an allowed place (GO, the Shop) closes it
  const offUi = useUi.subscribe(() => { if (usePicker.getState().open && !emoteAllowed()) closePicker(); });
  const offLobby = useLobby.subscribe(() => { if (usePicker.getState().open && !emoteAllowed()) closePicker(); });
  return () => { window.removeEventListener('keydown', onKey, { capture: true }); offUi(); offLobby(); closePicker(); };
}
