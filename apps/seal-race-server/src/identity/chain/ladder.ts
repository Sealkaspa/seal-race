/**
 * The fallback ladder: each room records on one rung, every move → 1 s → 3 s → 6 s → 12 s
 * windows, chosen by what our node is measured to accept, and steps back up when it recovers. A race never waits and
 * nobody is refused a race: only the number of transactions changes.
 *
 * Down one rung (wider windows), at most every `downEveryMs`:
 *   - the server-wide relay rate over the last 10 s is above `tpsMax`, or
 *   - this room's landing p95 over the last 30 s is above `slowMs`, or a record of this room was refused for load or
 *     lost, or the node is down.
 * Up one rung, after `upAfterMs` of calm: landing p95 under `fastMs`, no losses, and the server-wide rate plus this
 * room's extra rate at the next rung stays under 70 % of `tpsMax`.
 *
 * An alternative (one transaction per room per window, SINGLE|ANYONECANPAY) is not built. It would
 * be one more rung below 12 s (`RUNG_ROOM_TX`, reserved) whose records the relay stacks per room instead of
 * forwarding one by one; the ladder and the relay's per-room bookkeeping already key everything by room.
 */
import { CADENCES_MS } from '@kasseal/seal-race-net/chain';

/** Reserved for a stacked mode (not built): the room's moves in one stacked transaction per window. */
export const RUNG_ROOM_TX = -1;

/** Expected records per second per racing human at each rung (every move: ~0.75 presses/s). */
export const RATE_PER_HUMAN: Readonly<Record<number, number>> = Object.freeze({ 0: 0.75, 1000: 0.62, 3000: 0.33, 6000: 0.17, 12000: 0.085 });

export interface LadderOptions {
  tpsMax: number;
  startRungMs?: number;
  slowMs?: number;
  fastMs?: number;
  downEveryMs?: number;
  upAfterMs?: number;
}

interface RoomLadder {
  rung: number;
  humans: number;
  changedAt: number;
  /** [at, ms] of landings. */
  landings: [number, number][];
  troubleAt: number;
}

export class Ladder {
  readonly #o: Required<LadderOptions>;
  readonly #rooms = new Map<string, RoomLadder>();
  /** Submit times (server-wide), for the 10 s rate. */
  #submits: number[] = [];
  /** A room's rung changed: tell its players (`chainCadence`). */
  onChange: ((room: string, ms: number) => void) | null = null;

  constructor(o: LadderOptions) {
    this.#o = { startRungMs: 0, slowMs: 3_000, fastMs: 1_500, downEveryMs: 5_000, upAfterMs: 30_000, ...o };
  }

  #room(code: string, now: number): RoomLadder {
    let r = this.#rooms.get(code);
    if (!r) {
      r = { rung: CADENCES_MS.indexOf(this.#o.startRungMs as (typeof CADENCES_MS)[number]), humans: 0, changedAt: -Infinity, landings: [], troubleAt: -Infinity };
      if (r.rung < 0) r.rung = 0;
      this.#rooms.set(code, r);
    }
    return r;
  }

  /** The rung (ms) new races in this room use. */
  rungOf(code: string, now: number): number {
    return CADENCES_MS[this.#room(code, now).rung]!;
  }

  /** A race starts with this many recording humans. */
  racing(code: string, humans: number, now: number): void {
    this.#room(code, now).humans = humans;
  }

  submitted(now: number): void {
    this.#submits.push(now);
    if (this.#submits.length > 50_000) this.#submits = this.#submits.slice(-25_000);
  }

  /** Relay rate over the last 10 s, tx/s. */
  tps(now: number): number {
    const from = now - 10_000;
    let i = 0;
    while (i < this.#submits.length && this.#submits[i]! < from) i++;
    if (i > 0) this.#submits = this.#submits.slice(i);
    return this.#submits.length / 10;
  }

  landed(code: string, ms: number, now: number): void {
    const r = this.#room(code, now);
    r.landings.push([now, ms]);
    if (r.landings.length > 2_000) r.landings.splice(0, 1_000);
  }

  /** A record of this room was refused for load, lost, or the node is down. */
  trouble(code: string, now: number): void {
    this.#room(code, now).troubleAt = now;
  }

  #p95(r: RoomLadder, now: number): number {
    r.landings = r.landings.filter(([at]) => now - at <= 30_000);
    if (r.landings.length === 0) return 0;
    const v = r.landings.map(([, ms]) => ms).sort((a, b) => a - b);
    return v[Math.min(v.length - 1, Math.floor(0.95 * v.length))]!;
  }

  /** Re-decide every room's rung (call about once a second). */
  tick(now: number, nodeUp: boolean): void {
    const tps = this.tps(now);
    for (const [code, r] of this.#rooms) {
      const p95 = this.#p95(r, now);
      const since = now - r.changedAt;
      const bad = !nodeUp || tps > this.#o.tpsMax || p95 > this.#o.slowMs || now - r.troubleAt < this.#o.downEveryMs;
      if (bad) {
        if (r.rung < CADENCES_MS.length - 1 && since >= this.#o.downEveryMs) this.#set(code, r, r.rung + 1, now);
        continue;
      }
      if (r.rung === 0 || r.changedAt === -Infinity || since < this.#o.upAfterMs || now - r.troubleAt < this.#o.upAfterMs || p95 > this.#o.fastMs) continue;
      const extra = r.humans * (RATE_PER_HUMAN[CADENCES_MS[r.rung - 1]!]! - RATE_PER_HUMAN[CADENCES_MS[r.rung]!]!);
      if (tps + extra < 0.7 * this.#o.tpsMax) this.#set(code, r, r.rung - 1, now);
    }
  }

  #set(code: string, r: RoomLadder, rung: number, now: number): void {
    r.rung = rung;
    r.changedAt = now;
    this.onChange?.(code, CADENCES_MS[rung]!);
  }

  forget(code: string): void {
    this.#rooms.delete(code);
  }

  /** Rooms per rung (metrics). */
  histogram(): Record<number, number> {
    const out: Record<number, number> = {};
    for (const ms of CADENCES_MS) out[ms] = 0;
    for (const r of this.#rooms.values()) out[CADENCES_MS[r.rung]!]!++;
    return out;
  }
}
