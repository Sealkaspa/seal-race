/**
 * Your own emotes and chat lines on Kaspa, the pure part: the short notes under the lobby's "Drag or A D" hint
 * ("Emote on Kaspa · 0.0021 KAS to miners · 0.8 s"). `store.ts` adds and updates them, `bits.tsx` draws them.
 *
 * - A note starts as "Sending…" when its record is queued; it shows the fee only once Kaspa accepted the record (the
 *   fee the built transaction paid, the same number the race's "KAS to miners" adds up), with the landing time.
 * - A record that was refused, or never built (no coin with room), says so: nothing went to miners.
 * - Several at once stack, newest on top, at most MAX_SENDS; a settled one fades after SETTLED_MS.
 * Only the local player's own records: other players' emotes keep their small tick, their lines their dot.
 */
import { kasShort, secs } from './moments.ts';

export type OwnSendKind = 'emote' | 'chat';
export type OwnSendState = 'sending' | 'landed' | 'failed' | 'blocked';
/** Why a press sent nothing (state.ts SpendBlock): the note asks for the deposit (or the wallet back). */
export type OwnSendBlock = 'wallet' | 'other-tab' | 'no-deposit' | 'top-up';

export interface OwnSend {
  id: number;
  kind: OwnSendKind;
  /** Emotes in the record (a burst the coins could not keep up with goes out merged). */
  n: number;
  state: OwnSendState;
  /** The record's fee to miners, sompi (landed only). */
  fee?: bigint;
  /** Send to acceptance, ms (landed only). */
  ms?: number;
  txid?: string;
  /** 'blocked': why nothing was sent. */
  block?: OwnSendBlock;
  /** When it reached its state (Date.now()): a settled note fades SETTLED_MS after this. */
  at: number;
}

export const MAX_SENDS = 3;
/** A landed or failed note stays this long (it fades in its last part). */
export const SETTLED_MS = 3_000;
/** A note still sending after this long leaves quietly (the record may still land; the chat dot shows it). */
export const SENDING_MAX_MS = 20_000;
/** A "Deposit to send emotes" note stays this long (long enough to press its Deposit). */
export const BLOCKED_MS = 6_000;

/** How long a note stays in its state. */
export const noteLife = (s: Pick<OwnSend, 'state'>): number => (s.state === 'sending' ? SENDING_MAX_MS : s.state === 'blocked' ? BLOCKED_MS : SETTLED_MS);

/** Add a note on top; the oldest beyond `max` go. */
export function addSend(list: readonly OwnSend[], s: OwnSend, max = MAX_SENDS): OwnSend[] {
  return [s, ...list].slice(0, max);
}

/** Update one note (nothing when it already left). */
export function patchSend(list: readonly OwnSend[], id: number, patch: Partial<Omit<OwnSend, 'id'>>): OwnSend[] {
  return list.some((s) => s.id === id) ? list.map((s) => (s.id === id ? { ...s, ...patch } : s)) : list as OwnSend[];
}

/** The notes still on screen at `now`. */
export function liveSends(list: readonly OwnSend[], now: number): OwnSend[] {
  return list.filter((s) => now - s.at < noteLife(s));
}

/** The note's words: a title and the line after it. */
export function sendText(s: OwnSend): { text: string; sub: string } {
  if (s.state === 'blocked') {
    const verb = s.kind === 'chat' ? 'chat' : 'send emotes';
    if (s.block === 'wallet') return { text: 'Your wallet switched', sub: 'switch it back to send anything' };
    if (s.block === 'other-tab') return { text: 'Your deposit is in use in another tab', sub: 'nothing was sent' };
    return { text: s.block === 'top-up' ? `Top up to ${verb}` : `Deposit to ${verb}`, sub: `each one is a Kaspa transaction` };
  }
  const what = s.kind === 'chat' ? 'Message' : s.n > 1 ? `${s.n} emotes` : 'Emote';
  if (s.state === 'failed') return { text: `${what} not recorded on Kaspa`, sub: 'no fee charged' };
  if (s.state === 'sending') return { text: `${what} on Kaspa`, sub: 'Sending…' };
  const fee = s.fee !== undefined ? `${kasShort(s.fee)} KAS to miners` : '';
  return { text: `${what} on Kaspa`, sub: [fee, s.ms !== undefined ? secs(s.ms) : ''].filter(Boolean).join(' · ') };
}
