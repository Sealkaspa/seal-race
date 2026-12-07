/**
 * The move recorder (every move is its own Kaspa transaction), with
 * the window batcher kept as the fallback ladder the server can order (1 s, 3 s, 6 s, 12 s).
 * Pure (no timers, no chain): the store polls it a few times a second outside the frame loop and sends what it
 * returns. Nothing in a race ever waits for it.
 *
 * - **Every move (window 0, the default):** each press becomes one record at once (k = the move's index).
 *
 * - **Windows (the fallback):** a window closes every `windowMs` from the race start; a window with no move sends
 *   nothing.
 * - **Catch-up and merging (§3.4):** while the cap of records still waiting for Kaspa is reached (`maxPendingMoves`
 *   in every-move mode, `maxPending` with windows), or the node is down, moves are held; when the backlog lands they
 *   go out merged in one catch-up record (k jumps to the last one merged), split only at the payload cap.
 * - **Cadence and widening (§3.4, §3.5):** the server's cadence (6 s, 12 s when the relay is busy) and the deposit's
 *   budget widen the window; a wider window takes effect from the next window.
 * - **Dropped chain:** `requeue` puts the lost moves back in front, sent as the next catch-up.
 * - **Race end:** `finish` closes the open window; the rest still goes out after the race.
 */
import { MAX_MOVES_PER_BATCH } from './codec.ts';
import type { Move } from './codec.ts';

export interface SentMove extends Move {
  /** The input's sequence number (resends after a reconnect carry the same one). */
  seq: number;
}

export interface Batch {
  /** The batch's window index (a merged batch: the last window in it, so k jumps). */
  k: number;
  moves: Move[];
  /** Windows merged into it (1 = a normal batch). */
  windows: number;
}

/** The ladder: every move (0), then windows. */
export const CADENCE_LADDER = [0, 1_000, 3_000, 6_000, 12_000] as const;

export interface BatcherOptions {
  /** 0 = every move its own record (default); else the window length. */
  windowMs?: number;
  /** Records waiting for Kaspa before windows are held and merged (window modes). */
  maxPending?: number;
  /** The same in every-move mode (a burst of presses chains a little deeper before it merges). */
  maxPendingMoves?: number;
  maxMoves?: number;
}

interface Held { k: number; moves: Move[]; windows: number }

export class Batcher {
  readonly maxPending: number;
  /** Records waiting before every-move mode merges (the tab sets it to its coins × 2: each coin is its own chain). */
  maxPendingMoves: number;
  readonly maxMoves: number;
  private mode = -1;
  private moveIdx = 0;
  private baseMs: number;
  private widenedMs: number;
  private winEnd = 0;
  private winIdx = 0;
  private started = false;
  private finished = false;
  private open: Move[] = [];
  private held: Held[] = [];
  private seen = new Set<number>();
  /** Moves handed out in batches so far. */
  sentMoves = 0;

  constructor(o: BatcherOptions = {}) {
    this.baseMs = o.windowMs ?? 0;
    this.widenedMs = this.baseMs;
    this.maxPending = o.maxPending ?? 3;
    this.maxPendingMoves = o.maxPendingMoves ?? 6;
    this.maxMoves = Math.min(o.maxMoves ?? MAX_MOVES_PER_BATCH, MAX_MOVES_PER_BATCH);
  }

  /** Every move its own record now. */
  get everyMove(): boolean {
    return this.windowMs === 0;
  }

  /** The window in force now (0 = every move). */
  get windowMs(): number {
    return Math.max(this.baseMs, this.widenedMs);
  }

  /** Moves collected and not yet handed out. */
  get backlog(): number {
    return this.open.length + this.held.reduce((a, h) => a + h.moves.length, 0);
  }

  /** Nothing left to send (after `finish`). */
  get drained(): boolean {
    return this.finished && this.backlog === 0;
  }

  /** The race's GO moment (local ms): windows count from here. */
  start(nowMs: number): void {
    this.started = true;
    this.winIdx = 0;
    this.mode = this.windowMs;
    this.winEnd = nowMs + this.windowMs;
  }

  /** The player's own presses as sent to the server ([seq, tick, action]); duplicates (resends) are ignored. */
  add(inputs: readonly SentMove[]): void {
    if (this.finished) return;
    for (const m of inputs) {
      if (this.seen.has(m.seq)) continue;
      this.seen.add(m.seq);
      this.open.push({ tick: m.tick, action: m.action });
    }
    if (this.started && this.everyMove) this.closeMoves();
  }

  /** The server's step on the ladder for this race (0 every move; 1 s, 3 s, 6 s, 12 s when its node is busy). */
  setCadence(ms: number): void {
    this.baseMs = ms <= 0 ? 0 : Math.max(1_000, ms);
  }

  /** The deposit budget's window (money.ts `windowFor`). */
  setWidened(ms: number): void {
    this.widenedMs = ms;
  }

  /**
   * Close the windows that ended by `nowMs` and return what to send now.
   * `pending`: records of this coin still waiting for Kaspa; `nodeUp`: the node takes transactions.
   */
  poll(nowMs: number, pending: number, nodeUp: boolean): Batch[] {
    if (this.started && !this.finished) {
      if (this.windowMs !== this.mode) {
        // a step on the ladder: what was collected goes out under the old mode, the new one starts now
        if (this.mode !== 0) this.closeWindow(); // (in every-move mode nothing waits: moves are closed as they come)
        this.mode = this.windowMs;
        this.winEnd = nowMs + this.windowMs;
      }
      if (this.everyMove) this.closeMoves();
      else {
        while (nowMs >= this.winEnd) {
          this.closeWindow();
          this.winEnd += this.windowMs;
        }
      }
    }
    return this.drain(pending, nodeUp);
  }

  /** The seat finished (or the race ended): close the open window; what is left goes out as it can. */
  finish(): void {
    if (this.finished) return;
    if (this.started) this.closeWindow();
    this.finished = true;
  }

  /** A dropped chain: these batches never landed; their moves go out again first. */
  requeue(batches: readonly Batch[]): void {
    const moves = batches.flatMap((b) => b.moves);
    if (moves.length === 0) return;
    this.sentMoves -= moves.length;
    const k = batches.reduce((a, b) => Math.max(a, b.k), 0);
    this.held.unshift({ k, moves, windows: batches.reduce((a, b) => a + b.windows, 0) });
  }

  private closeMoves(): void {
    for (const m of this.open) this.held.push({ k: this.moveIdx++, moves: [m], windows: 1 });
    this.open = [];
  }

  private closeWindow(): void {
    if (this.open.length > 0) this.held.push({ k: this.winIdx, moves: this.open, windows: 1 });
    this.open = [];
    this.winIdx++;
  }

  private drain(pending: number, nodeUp: boolean): Batch[] {
    if (!nodeUp || this.held.length === 0) return [];
    let slots = (this.everyMove ? this.maxPendingMoves : this.maxPending) - pending;
    if (slots <= 0) return [];
    // every move, keeping up: one record each
    if (this.everyMove && this.held.length <= slots) {
      const out = this.held.map((h) => ({ k: h.k, moves: h.moves, windows: h.windows }));
      this.sentMoves += out.reduce((a, b) => a + b.moves.length, 0);
      this.held = [];
      return out;
    }
    // everything held goes out together (a single window normally; a merged catch-up after a backlog)
    const moves = this.held.flatMap((h) => h.moves);
    const k = this.held[this.held.length - 1]!.k;
    const windows = this.held.reduce((a, h) => a + h.windows, 0);
    const out: Batch[] = [];
    let i = 0;
    while (i < moves.length && slots > 0) {
      const part = moves.slice(i, i + this.maxMoves);
      i += part.length;
      out.push({ k, moves: part, windows: i >= moves.length ? windows : 0 });
      slots--;
    }
    const rest = moves.slice(i);
    this.held = rest.length > 0 ? [{ k, moves: rest, windows }] : [];
    this.sentMoves += i;
    return out;
  }
}
