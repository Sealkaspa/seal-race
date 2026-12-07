/**
 * The "Kaspa moment" line beside the HUD chip: which short message, if any, to show as the player's own records land.
 * Pure (no timers, no DOM): the HUD feeds it each landing and asks it a few times a second what to show.
 *
 * At about one landing a second a line per landing would be noise, so:
 * - every landing pulses the chip and ticks its counters (the HUD does that, not this);
 * - one message at a time, ~2.4 s each, with a short gap; what comes in meanwhile is merged or waits;
 * - what is worth a line: the first landing (the very first one on this browser gets its own words), the 10th, 50th
 *   and every 100th transaction of a race, a new fastest landing of the race (after a few, at most every 12 s), and
 *   otherwise a merged recap every ~14 s ("6 moves landed · avg 1.3 s", or what went to miners).
 * Only what the chain told the tab: landing times and fees of records Kaspa accepted.
 */

export interface Landing {
  /** A move record of this race (chat lines are shown by their dot, emotes by their tick: no line of their own). */
  kind: 'move' | 'chat' | 'emote';
  /** Send to acceptance, ms. */
  ms: number;
  /** The record's fee to miners, sompi. */
  fee: bigint;
  /** Moves in the record (1 when every move is its own transaction). */
  moves: number;
}

/** 'summary': the race-end line (the HUD shows it itself). */
export type MomentTone = 'tick' | 'first' | 'milestone' | 'fastest' | 'miners' | 'summary';

export interface Moment {
  id: number;
  tone: MomentTone;
  text: string;
  sub?: string;
}

export const SHOW_MS = 2_400;
export const GAP_MS = 700;
/** A merged recap at most this often. */
export const RECAP_MS = 14_000;
const FASTEST_AFTER = 5;
const FASTEST_EVERY_MS = 12_000;
/** A new best must beat the old one by this much to be news. */
const FASTEST_BY_MS = 50;
/** A candidate older than this is dropped (it is no longer "now"). */
const STALE_MS = 4_000;

const PRIORITY: Record<MomentTone, number> = { summary: 6, first: 5, milestone: 4, fastest: 3, tick: 2, miners: 1 };

export const secs = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/** KAS from sompi for a pop: 4 decimals below 0.01, else 3 (mainnet-safe: it is what the records paid). */
export function kasShort(sompi: bigint): string {
  const v = Number(sompi) / 1e8;
  return v === 0 ? '0' : v < 0.01 ? v.toFixed(4) : v.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

export const isMilestone = (n: number): boolean => n === 10 || n === 50 || (n > 0 && n % 100 === 0);

interface Cand { m: Omit<Moment, 'id'>; at: number }

export class Moments {
  /** The very first landing on this browser is still to come. */
  firstEver: boolean;
  landed = 0;
  fee = 0n;
  best = Infinity;
  private id = 0;
  private cand: Cand | null = null;
  private showingUntil = 0;
  private freeAt = 0;
  private lastFastestAt = -Infinity;
  private lastRecapAt = 0;
  private recapAlt = false;
  /** Since the last message on screen: landings, their time and fees (the merged recap). */
  private since = { n: 0, moves: 0, ms: 0, fee: 0n };

  constructor(firstEver = false) {
    this.firstEver = firstEver;
  }

  /** A new race: the counters start again (the first-ever flag stays). */
  reset(now: number): void {
    this.landed = 0;
    this.fee = 0n;
    this.best = Infinity;
    this.cand = null;
    this.lastFastestAt = -Infinity;
    this.lastRecapAt = now;
    this.since = { n: 0, moves: 0, ms: 0, fee: 0n };
  }

  /** One of the player's records landed. */
  land(l: Landing, now: number): void {
    if (l.kind !== 'move') return;
    this.landed++;
    this.fee += l.fee;
    this.since.n++;
    this.since.moves += l.moves;
    this.since.ms += l.ms;
    this.since.fee += l.fee;
    const prevBest = this.best;
    if (l.ms < this.best) this.best = l.ms;
    if (this.landed === 1) {
      if (this.firstEver) {
        this.firstEver = false;
        this.offer({ tone: 'first', text: 'Your first move is on Kaspa', sub: `landed in ${secs(l.ms)}` }, now);
      } else this.offer({ tone: 'tick', text: `On Kaspa · ${secs(l.ms)}`, sub: 'first move of the race' }, now);
      return;
    }
    if (isMilestone(this.landed)) {
      this.offer({ tone: 'milestone', text: `${this.landed} Kaspa transactions`, sub: `${kasShort(this.fee)} KAS to miners` }, now);
      return;
    }
    if (this.landed > FASTEST_AFTER && l.ms <= prevBest - FASTEST_BY_MS && now - this.lastFastestAt >= FASTEST_EVERY_MS) {
      this.lastFastestAt = now;
      this.offer({ tone: 'fastest', text: `${secs(l.ms)} · fastest yet`, sub: 'move to Kaspa' }, now);
    }
  }

  private offer(m: Omit<Moment, 'id'>, now: number): void {
    if (this.cand && now - this.cand.at < STALE_MS && PRIORITY[this.cand.m.tone] > PRIORITY[m.tone]) return;
    this.cand = { m, at: now };
  }

  /** Is a message on screen now? */
  showing(now: number): boolean {
    return now < this.showingUntil;
  }

  /** The message to put on screen now, or null (one at a time: null while one is showing or in its gap). */
  next(now: number): Moment | null {
    if (now < this.freeAt) return null;
    if (this.cand && now - this.cand.at >= STALE_MS) this.cand = null;
    let m = this.cand?.m ?? null;
    if (!m && this.since.n > 0 && now - this.lastRecapAt >= RECAP_MS) {
      const s = this.since;
      this.recapAlt = !this.recapAlt;
      m = this.recapAlt
        ? { tone: 'tick', text: `${s.moves} ${s.moves === 1 ? 'move' : 'moves'} landed on Kaspa`, sub: `avg ${secs(s.ms / s.n)}` }
        : { tone: 'miners', text: `+${kasShort(s.fee)} KAS to miners`, sub: `${s.n} ${s.n === 1 ? 'transaction' : 'transactions'}` };
    }
    if (!m) return null;
    this.cand = null;
    this.lastRecapAt = now;
    this.since = { n: 0, moves: 0, ms: 0, fee: 0n };
    this.showingUntil = now + SHOW_MS;
    this.freeAt = now + SHOW_MS + GAP_MS;
    return { ...m, id: ++this.id };
  }
}
