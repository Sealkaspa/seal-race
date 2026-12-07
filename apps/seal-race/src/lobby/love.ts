/**
 * The lobby "Kaspa Love" heart throw, now the emote picker's Heart (lobby/emotes.ts): only the player's
 * own H press, the picker or the "send love" hint sends one, never on its own. Where, and back to back (a new one
 * replaces the one playing), are the emote rules. In a room it is one networked event (the server relays it to everyone
 * in the room, the sender too); without a room (offline practice lobby) it plays locally.
 */
import { EMOTE_HEART } from '@kasseal/seal-race-net';
import { emoteAllowed, sendEmote } from './emotes';
/** The id used for the local player's own heart when there is no room. */
export const LOCAL_LOVE = 'local';

const listeners = new Set<(from: string) => void>();

/** Subscribe to hearts thrown in this lobby (player id, or LOCAL_LOVE). */
export function onLove(cb: (from: string) => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

/** A heart arrived (lobby/emotes.ts emitEmote). */
export function emitLove(from: string): void {
  for (const cb of listeners) cb(from);
}

/** Is a heart possible right now (the emote places: lobby, podium, results, after your finish)? */
export function loveAllowed(): boolean {
  return emoteAllowed();
}

/** The player sends love (H or the hint). Returns false when not here. */
export function sendLove(): boolean {
  return sendEmote(EMOTE_HEART);
}

/** True while the user is typing (a text field or editable element has focus): H must type an "h" then. */
export function typing(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}
