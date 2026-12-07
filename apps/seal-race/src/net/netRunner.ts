/**
 * The networked race runner: the same RaceRunner the Scene already renders,
 * fed by the rollback core instead of the local loop.
 *
 * Each frame it sends the player's key presses (tagged for a tick a little
 * ahead), works out the present tick from the server clock, and asks the core
 * to bring the predicted state there (rolling back first if the server's
 * frames differ from the prediction). Events fire once per distinct event,
 * including ones that only appear after a rollback.
 */
import { COUNTDOWN_TICKS, TICK_HZ, hashState } from '../game/sim';
import type { RaceEvent, RaceState } from '../game/sim';
import { RaceRunner, PLAYER_SEAT } from '../game/loop';
// presses are timestamped and sent from the key handler (the 30 fps mode no longer batches them per frame)
import { LEGACY_INPUT, drainTimed, setInputSink } from '../game/input';
import type { Action } from '../game/sim';
import { CorrectionSmoother, RollbackCore } from '@kasseal/seal-race-net';
import type { Loadout, RaceInfo, WireInput } from '@kasseal/seal-race-net';

/** What the runner needs from the connection. */
export interface NetRaceLink {
  /** Server time now (ms), from the ping/pong clock offset. */
  serverNow(): number;
  /** Server time of tick 0, or null before raceStart. */
  startAt(): number | null;
  /** Ticks to run ahead of the server (about one-way latency + 1). */
  leadTicks(): number;
  sendInputs(race: number, inputs: WireInput[]): void;
  requestResync(race: number): void;
}

/** A large clock error snaps instead of slewing. */
const SNAP_TICKS = 20;

function eventKey(ev: RaceEvent): string {
  switch (ev.type) {
    case 'start': return `s${ev.tick}`;
    case 'bump': return `b${ev.tick}:${ev.by}:${ev.target}`;
    case 'fish': case 'hit': case 'ramp': return `${ev.type}${ev.tick}:${ev.seat}:${ev.item}`;
    case 'finish': return `f${ev.tick}:${ev.seat}`;
    case 'dive': case 'surface': case 'shortcut': return `${ev.type}${ev.tick}:${ev.seat}:${ev.route}`;
    default: return `${(ev as { type: string }).type}${(ev as { tick: number }).tick}:${(ev as { seat?: number }).seat ?? -1}`;
  }
}

export class NetRaceRunner extends RaceRunner {
  readonly info: RaceInfo;
  readonly core: RollbackCore;
  private readonly link: NetRaceLink;
  /** Smoothed present tick (fractional). */
  private ft = 0;
  private readonly fired = new Map<string, number>();
  private resyncAsked = -1;
  /** Blends rollback corrections over ~100 ms where seals are drawn (the sim stays exact). */
  readonly smoother: CorrectionSmoother;
  /** Frame times during the race (ms), for the end-of-race report. */
  readonly frameMs: number[] = [];
  /** performance.now() of the last advance (when `ft` was last set). */
  private advancedAt = 0;
  /** Presses sent from the key handler / from the per-frame flush (debug). */
  readonly sentFrom = { key: 0, frame: 0 };

  constructor(info: RaceInfo, core: RollbackCore, link: NetRaceLink) {
    super(info.seed, info.track, { config: core.config, state: core.pred });
    this.info = info;
    this.core = core;
    this.link = link;
    this.ft = core.pred.tick;
    this.smoother = new CorrectionSmoother(this.seats);
    setInputSink((a, t) => this.takeKey(a, t));
  }

  /** Drawn distance: the interpolated state plus the fading correction offset. */
  override sAt(seat: number, alpha: number): number {
    return super.sAt(seat, alpha) + this.smoother.offS[seat]!;
  }

  override laneAt(seat: number, alpha: number): number {
    return super.laneAt(seat, alpha) + this.smoother.offLane[seat]!;
  }

  override seatName(seat: number): string {
    const h = this.info.humans.find((x) => x.seat === seat);
    if (h) return seat === PLAYER_SEAT ? `${h.name} (you)` : h.name;
    return `Bot ${seat}`;
  }

  override isBotSeat(seat: number): boolean {
    return this.info.bots.includes(seat);
  }

  override loadoutOf(seat: number): Loadout | null {
    return this.info.humans.find((x) => x.seat === seat)?.loadout ?? null;
  }

  override advance(dtSec: number): number {
    if (!this.running) return 1;
    const core = this.core;
    const st = this.state;
    this.sendKeys();
    const startAt = this.link.startAt();
    let target = st.tick;
    if (startAt !== null) {
      const exact = ((this.link.serverNow() - startAt) * TICK_HZ) / 1000 + this.link.leadTicks();
      this.ft += Math.min(dtSec, 0.25) * TICK_HZ;
      const err = exact - this.ft;
      if (Math.abs(err) > SNAP_TICKS) this.ft = exact;
      else this.ft += err * Math.min(1, dtSec * 2);
      if (this.ft < 0) this.ft = 0;
      this.advancedAt = performance.now();
      // draw the newest predicted tick: the state is stepped to the tick AFTER the
      // drawn moment and interpolated back to it, so nothing is drawn a tick late
      target = Math.floor(this.ft) + 1;
    }
    const sm = this.smoother;
    const a0 = this.alphaHint;
    core.advance(
      target,
      (_s: RaceState, _resim: boolean) => this.onStep(),
      () => {
        // a rollback: remember where every seal is drawn, then take the corrected state
        for (let i = 0; i < this.seats; i++) sm.capture(i, super.sAt(i, a0), super.laneAt(i, a0), this.curRoute[i]!);
        this.resetEndpoints();
      },
      () => {
        // re-simulated back to where it was: the difference fades instead of jumping
        for (let i = 0; i < this.seats; i++) sm.settle(i, super.sAt(i, a0), super.laneAt(i, a0), this.curRoute[i]!);
        sm.done();
      },
    );
    sm.decay(dtSec);
    if (st.phase === 'racing' && this.frameMs.length < 20_000) this.frameMs.push(dtSec * 1000);
    if (core.mismatch && this.resyncAsked !== core.mismatch.tick) {
      this.resyncAsked = core.mismatch.tick;
      this.link.requestResync(this.info.id);
    }
    if (core.finishHash !== null && this.finishHash === null && core.logComplete) {
      this.finishHash = core.finishHash;
      if (this.inputLog.length === 0) for (const i of core.log) this.inputLog.push(i);
    }
    // ahead of what the prediction may show (no frames lately): hold the last tick
    this.alphaHint = st.tick < target || startAt === null ? 1 : Math.max(0, Math.min(1, this.ft - Math.floor(this.ft)));
    return this.alphaHint;
  }

  /** The race is over on the server: adopt its final hash and the full log (for the replay check). */
  finishWith(hash: string, fullLog: readonly import('../game/sim').InputEvent[]): void {
    this.finishHash = hash;
    this.inputLog.length = 0;
    for (const i of fullLog) this.inputLog.push(i);
  }

  /** The present tick (fractional) at a performance.now() time: the last frame's, moved on by the time since. */
  private ftAt(t: number): number {
    return this.ft + (Math.max(0, t - this.advancedAt) * TICK_HZ) / 1000;
  }

  /** Tag and send one press. Returns false when it must wait for a frame (no race clock yet). */
  private sendOne(a: Action, t: number | null, out: WireInput[]): boolean {
    const p = this.core.pred;
    // tagged from the tick being drawn when the key went down (the prediction is one tick past it);
    // addLocal never tags below what is already predicted
    const drawn = t === null || LEGACY_INPUT ? Math.floor(this.ft) : Math.floor(this.ftAt(t));
    const tag = Math.max(p.tick, drawn + this.info.inputDelay);
    if (p.phase === 'finished' || (p.phase === 'countdown' && tag < COUNTDOWN_TICKS)) return true;
    const r = this.core.addLocal(a, tag);
    if (r) out.push([r.seq, r.tick, r.code]);
    return true;
  }

  /** From the key handler: send at once, so a press never waits for the next frame. */
  private takeKey(a: Action, t: number): boolean {
    if (!this.running || this.advancedAt === 0 || this.link.startAt() === null) return false;
    const out: WireInput[] = [];
    this.sendOne(a, t, out);
    if (out.length) { this.link.sendInputs(this.info.id, out); this.sentFrom.key += out.length; }
    return true;
  }

  /** Per frame: whatever the key handler could not send yet (before the race clock, or ?legacyinput=1). */
  private sendKeys(): void {
    const actions = drainTimed();
    if (actions.length === 0) return;
    const out: WireInput[] = [];
    for (const { a, t } of actions) this.sendOne(a, this.advancedAt ? t : null, out);
    if (out.length) { this.link.sendInputs(this.info.id, out); this.sentFrom.frame += out.length; }
  }

  private onStep(): void {
    this.beginTick();
    this.endTick(false);
    const st = this.state;
    const fresh: RaceEvent[] = [];
    for (const ev of st.events) {
      const k = eventKey(ev);
      if (this.fired.has(k)) continue;
      this.fired.set(k, ev.tick);
      fresh.push(ev);
    }
    if (fresh.length) this.fireEvents(fresh);
    if (this.fired.size > 512) {
      const floor = this.core.conf.tick - 120;
      for (const [k, t] of this.fired) if (t < floor) this.fired.delete(k);
    }
  }

  /** Debug: confirmed vs predicted. */
  debug(): { conf: number; pred: number; rollbacks: number; hashChecks: number; pending: number; confHash: string; smoothed: number; snapped: number; sentFromKey: number; sentFromFrame: number; ownCorrections: number; laneSum: number; stuck: number[][] } {
    return {
      ownCorrections: this.smoother.perSeat[PLAYER_SEAT] ?? 0,
      stuck: (this.core as unknown as { pending: { seq: number; tick: number; eff: number }[] }).pending.map((p) => [p.seq, p.tick, p.eff]),
      laneSum: +this.smoother.laneSum.toFixed(2),
      sentFromKey: this.sentFrom.key,
      sentFromFrame: this.sentFrom.frame,
      smoothed: this.smoother.smoothed,
      snapped: this.smoother.snapped,
      conf: this.core.conf.tick,
      pred: this.core.pred.tick,
      rollbacks: this.core.rollbacks,
      hashChecks: this.core.hashChecks,
      pending: this.core.pendingCount,
      confHash: hashState(this.core.conf),
    };
  }
}
