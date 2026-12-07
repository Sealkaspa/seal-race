/**
 * Client rollback core: confirmed state + predicted state.
 *
 * - `conf` is stepped only with final inputs (the server's frames) plus the
 *   bots, so it equals the server's state at the same tick (checked by hash).
 * - `pred` is what the player sees: conf stepped on to the present tick with
 *   the local player's not-yet-confirmed inputs; other humans are predicted to
 *   do nothing. Its object identity never changes (renderers hold it).
 * - When frames arrive that differ from what the prediction used, `pred` is
 *   rolled back to `conf` and re-simulated to where it was.
 *
 * Pure: no clocks, no sockets. The caller decides the target tick.
 */
import { cloneRace, copyRaceInto, createRace, hashState, restoreRace } from '@kasseal/seal-race-sim';
import type { Action, InputEvent, RaceConfig, RaceSnapshot, RaceState } from '@kasseal/seal-race-sim';
import { netStep } from './netsim.ts';
import { MAX_PREDICT_TICKS, actionCode, actionOf } from './protocol.ts';
import type { WireFrame, WireInput } from './protocol.ts';

/**
 * An own input still unconfirmed this many ticks (2 s) after conf passed its tag is given up: the server never got it
 * (a send lost while the socket was down) or its confirmation was lost with the old socket. Left pending it would be
 * re-applied at every rollback and never match the server, a rollback on every frames message for the rest of the
 * race. If the server did take it after all, its frame still applies it to conf (one rollback, then correct).
 */
export const PENDING_STALE_TICKS = 120;
/** After a reconnect, own inputs tagged more than this many ticks (1 s) before the present are not re-sent. */
export const RESEND_MAX_AGE_TICKS = 60;

interface Pending {
  seq: number;
  /** Tick it was tagged for. */
  tick: number;
  /** Tick the prediction applies it at (>= tick; later when the tag has already passed in conf). */
  eff: number;
  action: Action;
}

export interface Mismatch {
  tick: number;
  ours: string;
  theirs: string;
}

/** Called after each predicted step (`resim` = re-simulating after a rollback). */
export type StepHook = (state: RaceState, resim: boolean) => void;

function sig(list: readonly InputEvent[] | undefined): string {
  if (!list || list.length === 0) return '';
  return list.map((i) => i.seat * 16 + actionCode(i.action)).sort((a, b) => a - b).join(',');
}

export class RollbackCore {
  readonly config: RaceConfig;
  readonly bots: readonly number[];
  readonly mySeat: number;
  /** Confirmed state (tick = the server's upTo once caught up). */
  conf: RaceState;
  /** Predicted, displayed state. Same object for the whole race. */
  readonly pred: RaceState;
  /** Ticks < upTo are final. */
  upTo = 0;
  /** Every input conf was stepped with (humans + bots). Complete only if no snapshot was restored. */
  readonly log: InputEvent[] = [];
  logComplete = true;
  /** hashState(conf) when conf finished. */
  finishHash: string | null = null;
  /** Last hash mismatch (cleared by a snapshot). */
  mismatch: Mismatch | null = null;
  hashChecks = 0;
  rollbacks = 0;
  /** Hash mismatches seen this race (each one asks for a snapshot). */
  mismatches = 0;
  private seq = 0;
  private pending: Pending[] = [];
  /** Final human inputs not yet applied to conf, by tick. */
  private confirmed = new Map<number, InputEvent[]>();
  /** Human inputs the prediction used, by tick (signature). */
  private predUsed = new Map<number, string>();
  private hashes = new Map<number, string>();
  private dirty = false;

  constructor(config: RaceConfig, bots: readonly number[], mySeat: number) {
    this.config = config;
    this.bots = bots.slice();
    this.mySeat = mySeat;
    this.conf = createRace(config);
    this.pred = cloneRace(this.conf);
  }

  /** Inputs not confirmed yet (for tests and the debug overlay). */
  get pendingCount(): number {
    return this.pending.length;
  }

  /**
   * The local player acted: tag it for `tick` (normally pred.tick + input
   * delay). Returns what to send, or null when the action cannot matter.
   */
  addLocal(action: Action, tick: number): { seq: number; tick: number; code: number } | null {
    if (this.mySeat < 0 || this.pred.phase === 'finished') return null;
    const t = Math.max(tick, this.pred.tick, this.conf.tick);
    const seq = ++this.seq;
    this.pending.push({ seq, tick: t, eff: t, action });
    return { seq, tick: t, code: actionCode(action) };
  }

  /** Re-send helper: every unconfirmed input as [seq, tick, code]. */
  unconfirmed(): [number, number, number][] {
    return this.pending.map((p) => [p.seq, p.tick, actionCode(p.action)]);
  }

  /**
   * After a reconnect (the new socket's `resume` was just sent): the inputs to send again, as [seq, tick, code].
   * Presses made while the socket was down were never sent. The ones tagged within RESEND_MAX_AGE_TICKS of
   * `presentTick` (the server's tick now) go again: the server takes a seq it has not seen (a tag already passed is
   * applied at its next tick) and ignores one it has (by seq). Older ones are dropped here, so a press from seconds
   * ago never lands late and none stays pending.
   */
  resendAfterReconnect(presentTick: number): WireInput[] {
    this.dropPendingBefore(presentTick - RESEND_MAX_AGE_TICKS);
    return this.unconfirmed();
  }

  /** Forget own pending inputs tagged before `tick` (the prediction re-runs without them when it used them). */
  private dropPendingBefore(tick: number): void {
    const keep: Pending[] = [];
    for (const p of this.pending) {
      if (p.tick >= tick) keep.push(p);
      else if (p.eff < this.pred.tick) this.dirty = true;
    }
    this.pending = keep;
  }

  /** The server refused one of our inputs. */
  drop(seq: number): void {
    const i = this.pending.findIndex((p) => p.seq === seq);
    if (i < 0) return;
    const p = this.pending[i]!;
    this.pending.splice(i, 1);
    if (p.eff < this.pred.tick) this.dirty = true;
  }

  /** Final inputs for ticks < upTo, plus state hashes. Advances conf. */
  frames(upTo: number, f: readonly WireFrame[], h?: readonly (readonly [number, string])[]): void {
    for (const [tick, seat, code, seq] of f) {
      // our own input is confirmed by its seq even when its tick is already behind conf (a stale or
      // re-sent frame): left pending, it would be re-applied at every rollback and never match, a
      // rollback on every frames message for the rest of the race
      if (seat === this.mySeat && seq > 0) {
        const i = this.pending.findIndex((p) => p.seq === seq);
        if (i >= 0) this.pending.splice(i, 1);
      }
      const action = actionOf(code);
      if (action === undefined || tick < this.conf.tick) continue;
      const list = this.confirmed.get(tick);
      const ev: InputEvent = { tick, seat, action };
      if (list) list.push(ev);
      else this.confirmed.set(tick, [ev]);
    }
    if (h) for (const [tick, hash] of h) if (tick >= this.conf.tick) this.hashes.set(tick, hash);
    if (upTo <= this.upTo) return;
    // was the prediction for the newly final ticks right?
    const predictedTo = Math.min(upTo, this.pred.tick);
    for (let t = this.upTo; t < predictedTo; t++) {
      if (t < this.conf.tick) continue;
      if ((this.predUsed.get(t) ?? '') !== sig(this.confirmed.get(t))) { this.dirty = true; break; }
    }
    this.upTo = upTo;
    this.advanceConf();
    this.dropPendingBefore(this.conf.tick - PENDING_STALE_TICKS);
  }

  private advanceConf(): void {
    const c = this.conf;
    while (c.tick < this.upTo && c.phase !== 'finished') {
      const t = c.tick;
      const humans = this.confirmed.get(t) ?? [];
      for (const i of netStep(c, humans, this.bots)) this.log.push(i);
      this.confirmed.delete(t);
      this.predUsed.delete(t);
      const want = this.hashes.get(c.tick);
      if (want !== undefined) {
        this.hashes.delete(c.tick);
        this.hashChecks++;
        const ours = hashState(c);
        if (ours !== want && this.mismatch === null) {
          this.mismatch = { tick: c.tick, ours, theirs: want };
          this.mismatches++;
        }
      }
      if ((c.phase as string) === 'finished' && this.finishHash === null) this.finishHash = hashState(c);
    }
    if (this.pred.tick < c.tick) this.dirty = true;
  }

  /** Replace conf with the server's state (resync / resume). */
  restore(snap: RaceSnapshot): void {
    this.conf = restoreRace(this.config, snap);
    this.upTo = snap.tick;
    for (const t of [...this.confirmed.keys()]) if (t < snap.tick) this.confirmed.delete(t);
    for (const t of [...this.hashes.keys()]) if (t <= snap.tick) this.hashes.delete(t);
    this.predUsed.clear();
    // the snapshot already holds every input the server applied before its tick; an own input tagged before it that
    // is still pending was either applied (its frame went to the old socket) or never arrived: either way no frame
    // will confirm it now (one the server applies late still arrives as a frame and is applied to conf)
    this.pending = this.pending.filter((p) => p.tick >= snap.tick);
    this.mismatch = null;
    this.logComplete = false;
    this.finishHash = snap.phase === 'finished' ? hashState(this.conf) : null;
    this.dirty = true;
  }

  /**
   * Bring pred to `target` (never more than MAX_PREDICT_TICKS past conf),
   * rolling back first when the prediction went wrong. `onReset` runs after a
   * rollback copied conf into pred, `onRollbackDone` once the re-simulation is
   * back at the tick pred had reached (renderers measure the correction there),
   * and `onStep` after every step.
   */
  advance(target: number, onStep?: StepHook, onReset?: (state: RaceState) => void, onRollbackDone?: (state: RaceState) => void): void {
    const p = this.pred;
    if (this.dirty) {
      this.dirty = false;
      this.rollbacks++;
      const was = p.tick;
      copyRaceInto(p, this.conf);
      this.predUsed.clear();
      for (const q of this.pending) q.eff = Math.max(q.tick, this.conf.tick);
      onReset?.(p);
      const to = Math.min(was, this.conf.tick + MAX_PREDICT_TICKS);
      while (p.tick < to && p.phase !== 'finished') {
        this.stepPred();
        onStep?.(p, true);
      }
      onRollbackDone?.(p);
    }
    const limit = Math.min(target, this.conf.tick + MAX_PREDICT_TICKS);
    while (p.tick < limit && p.phase !== 'finished') {
      this.stepPred();
      onStep?.(p, false);
    }
  }

  private stepPred(): void {
    const p = this.pred;
    const t = p.tick;
    const humans: InputEvent[] = t < this.upTo ? (this.confirmed.get(t) ?? []).slice() : [];
    for (const q of this.pending) if (q.eff === t) humans.push({ tick: t, seat: this.mySeat, action: q.action });
    this.predUsed.set(t, sig(humans));
    netStep(p, humans, this.bots);
  }
}
