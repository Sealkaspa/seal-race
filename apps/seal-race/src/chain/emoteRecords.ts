/**
 * Emotes on Kaspa in the tab, the pure part: what to do
 * with an emote the server relayed, and which queued emotes the next record carries. `store.ts` does the rest.
 *
 * - The emote itself always plays at once (lobby/emotes.ts); the record follows on its own, never the other way round.
 * - Only your own emote is yours to record, and only when the server says so (`chain: 'pending'`: you have a deposit
 *   that can pay); on the in-page fake chain (client-only dev) whenever the tab holds a deposit that can pay.
 * - No deposit (or one at its floor): the emote plays unrecorded, and the tab may say once how to put them on Kaspa.
 * - Back to back: each emote is its own record while a coin has room (moves and chat lines share the coins); a burst
 *   the coins cannot keep up with waits and goes out merged, up to EMOTES_PER_RECORD_MAX in one record.
 */
import { EMOTES_PER_RECORD_MAX } from '@kasseal/seal-race-net/chain';

export interface QueuedEmote {
  /** The room's emote seq (the server's), or the tab's own count on the in-page fake chain. */
  seq: number;
  e: number;
  room: string;
}

export interface EmoteSeen {
  /** You sent it. */
  mine: boolean;
  /** The server's room emote seq (absent: the server does not put emotes on chain). */
  seq: number | undefined;
  /** The server expects a record from its sender. */
  pending: boolean;
  /** Where records go: the game server's node, the in-page fake chain, or nowhere yet (not signed in). */
  route: 'server' | 'fake' | null;
  /** This tab holds a deposit with a coin that can pay one more record (and no other tab holds it). */
  recordable: boolean;
  /** This tab holds a deposit at all (for the hint's wording). */
  hasDeposit: boolean;
  sponsored: boolean;
}

/** 'record': send its record; 'hint-deposit' / 'hint-topup': unrecorded, the tab may say once why; 'skip': nothing. */
export type EmoteAction = 'record' | 'hint-deposit' | 'hint-topup' | 'skip';

export function emoteAction(s: EmoteSeen): EmoteAction {
  if (!s.mine || s.route === null) return 'skip';
  const unrecorded = (): EmoteAction => (s.sponsored ? 'skip' : s.hasDeposit ? 'hint-topup' : 'hint-deposit');
  if (s.route === 'server') {
    if (s.seq === undefined) return 'skip'; // the server keeps emotes off chain
    if (s.pending) return s.recordable ? 'record' : 'skip'; // expected, but this tab cannot pay it (another tab holds it)
    return unrecorded();
  }
  return s.recordable ? 'record' : unrecorded();
}

/**
 * The emotes the next record carries: the queue's first emote and those after it from the same room, at most `max`.
 * Removed from the queue. Empty when the queue is.
 */
export function nextEmoteRecord(queue: QueuedEmote[], max: number = EMOTES_PER_RECORD_MAX): { room: string; list: QueuedEmote[] } | null {
  const head = queue[0];
  if (!head) return null;
  const list: QueuedEmote[] = [];
  for (let i = 0; i < queue.length && list.length < max;) {
    const q = queue[i]!;
    if (q.room !== head.room) { i++; continue; }
    queue.splice(i, 1);
    if (!list.some((x) => x.seq === q.seq)) list.push(q);
  }
  return { room: head.room, list };
}
