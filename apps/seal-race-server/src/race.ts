/**
 * One authoritative race: the sim at 60 Hz on the server clock, human inputs
 * scheduled by tick, bots computed by the shared netStep. Produces the frames
 * (final human inputs) and periodic state hashes the clients check against.
 */
import { COUNTDOWN_TICKS, TICK_HZ, createRace, hashState, raceSnapshot, sealMainS } from '@kasseal/seal-race-sim';
import type { InputEvent, RaceConfig, RaceSnapshot, RaceState } from '@kasseal/seal-race-sim';
import {
  FRAME_HEARTBEAT_TICKS, HASH_EVERY, MAX_ACTIONS_PER_SEC, MAX_ACTIONS_PER_TICK, MAX_INPUT_AHEAD, actionCode, actionOf, netConfig, netStep,
} from '@kasseal/seal-race-net';
import type { NetRaceSetup, RaceResults, ResultRow, WireFrame, Loadout } from '@kasseal/seal-race-net';

/** Never step more than this many ticks in one pump (a stalled process catches up gradually). */
const MAX_CATCHUP = 240;

export type SubmitResult = 'ok' | 'late' | 'dup' | 'drop';

interface Scheduled {
  ev: InputEvent;
  seq: number;
}

interface SeatGate {
  lastSeq: number;
  perTick: Map<number, number>;
  recent: number[];
}

export interface SeatInfo {
  seat: number;
  id: string | null;
  name: string;
  loadout: Loadout | null;
}

export class ServerRace {
  readonly id: number;
  readonly setup: NetRaceSetup;
  readonly config: RaceConfig;
  readonly state: RaceState;
  readonly startAt: number;
  /** Every human input as applied: [tick, seat, code]. */
  readonly humanLog: [number, number, number][] = [];
  /** Every input as applied (humans + bots), for the replay check. */
  readonly fullLog: InputEvent[] = [];
  lateInputs = 0;
  droppedInputs = 0;
  dupInputs = 0;
  finishHash: string | null = null;
  /** SHARE: per seat, the most tricks landed in one jump (a wipeout lands none); the share card's best combo. */
  readonly bestCombo = new Map<number, number>();
  private readonly airCombo = new Map<number, number>();
  private readonly schedule = new Map<number, Scheduled[]>();
  private readonly gates = new Map<number, SeatGate>();
  private outFrames: WireFrame[] = [];
  private outHashes: [number, string][] = [];
  private flushedUpTo = 0;

  constructor(id: number, setup: NetRaceSetup, startAt: number) {
    this.id = id;
    this.setup = setup;
    this.config = netConfig(setup);
    this.state = createRace(this.config);
    this.startAt = startAt;
  }

  get finished(): boolean {
    return this.state.phase === 'finished';
  }

  /** Tick due at server time `now`. */
  dueTick(now: number): number {
    if (now < this.startAt) return 0;
    return Math.floor(((now - this.startAt) * TICK_HZ) / 1000);
  }

  /**
   * A human input. Late ones (their tick already ran) go to the next tick,
   * duplicates (seq not above the last) are ignored, too-far-ahead and
   * over-rate ones are dropped.
   */
  submit(seat: number, seq: number, tick: number, code: number, now: number): SubmitResult {
    const action = actionOf(code);
    if (action === undefined || seat < 0 || seat >= this.setup.seats || this.setup.bots.includes(seat) || this.finished) {
      this.droppedInputs++;
      return 'drop';
    }
    let g = this.gates.get(seat);
    if (!g) {
      g = { lastSeq: 0, perTick: new Map(), recent: [] };
      this.gates.set(seat, g);
    }
    if (seq <= g.lastSeq) {
      this.dupInputs++;
      return 'dup';
    }
    g.lastSeq = seq;
    const next = this.state.tick;
    if (tick > next + MAX_INPUT_AHEAD) {
      this.droppedInputs++;
      return 'drop';
    }
    let res: SubmitResult = 'ok';
    let t = tick;
    if (t < next) {
      t = next;
      res = 'late';
    }
    while (g.recent.length > 0 && now - g.recent[0]! >= 1000) g.recent.shift();
    const n = g.perTick.get(t) ?? 0;
    if (n >= MAX_ACTIONS_PER_TICK || g.recent.length >= MAX_ACTIONS_PER_SEC) {
      this.droppedInputs++;
      return 'drop';
    }
    g.perTick.set(t, n + 1);
    g.recent.push(now);
    this.add(t, { tick: t, seat, action }, seq);
    if (res === 'late') this.lateInputs++;
    return res;
  }

  /** A server-made input at the next tick (seq 0), e.g. releasing Seal Train when a player drops. */
  inject(seat: number, action: InputEvent['action']): void {
    if (this.finished) return;
    const t = this.state.tick;
    this.add(t, { tick: t, seat, action }, 0);
  }

  private add(t: number, ev: InputEvent, seq: number): void {
    const list = this.schedule.get(t);
    if (list) list.push({ ev, seq });
    else this.schedule.set(t, [{ ev, seq }]);
  }

  /**
   * Step every tick due by `now`. Returns the number of ticks stepped.
   * `onLate(ms)` gets, per tick, how long after its due time it was stepped.
   */
  advance(now: number, onLate?: (ms: number) => void): number {
    const due = this.dueTick(now);
    let n = 0;
    while (this.state.tick < due && !this.finished && n < MAX_CATCHUP) {
      // tick t is due once (t + 1) whole ticks have elapsed since startAt
      if (onLate) onLate(now - (this.startAt + ((this.state.tick + 1) * 1000) / TICK_HZ));
      this.stepOnce();
      n++;
    }
    return n;
  }

  /** One tick (exposed for tests that drive the race without a clock). */
  stepOnce(): void {
    const st = this.state;
    const t = st.tick;
    const sched = this.schedule.get(t) ?? [];
    this.schedule.delete(t);
    for (const g of this.gates.values()) g.perTick.delete(t);
    const humans = sched.map((s) => s.ev);
    for (const s of sched) {
      const code = actionCode(s.ev.action);
      this.humanLog.push([t, s.ev.seat, code]);
      this.outFrames.push([t, s.ev.seat, code, s.seq]);
    }
    for (const i of netStep(st, humans, this.setup.bots)) this.fullLog.push(i);
    for (const e of st.events) { // SHARE: this tick's events (the sim clears them every step)
      if (e.type === 'trick' && e.ok) this.airCombo.set(e.seat, e.combo);
      else if (e.type === 'wipeout') this.airCombo.delete(e.seat);
      else if (e.type === 'trickLand') {
        const n = this.airCombo.get(e.seat) ?? 0;
        if (n > (this.bestCombo.get(e.seat) ?? 0)) this.bestCombo.set(e.seat, n);
        this.airCombo.delete(e.seat);
      }
    }
    if (st.tick % HASH_EVERY === 0) this.outHashes.push([st.tick, hashState(st)]);
    if (st.phase === 'finished' && this.finishHash === null) this.finishHash = hashState(st);
  }

  /**
   * The frames message body since the last flush, or null when there is
   * nothing to send yet: a message goes out at once when it carries an input
   * or a hash, or when the race finished; empty ticks wait for the heartbeat
   * (FRAME_HEARTBEAT_TICKS). `force` sends whatever ticks ran (before a
   * snapshot, so the two line up).
   */
  flush(force = false): { upTo: number; f: WireFrame[]; h?: [number, string][] } | null {
    if (this.state.tick === this.flushedUpTo) return null;
    const due = force || this.outFrames.length > 0 || this.outHashes.length > 0 || this.finished
      || this.state.tick - this.flushedUpTo >= FRAME_HEARTBEAT_TICKS;
    if (!due) return null;
    this.flushedUpTo = this.state.tick;
    const out: { upTo: number; f: WireFrame[]; h?: [number, string][] } = { upTo: this.state.tick, f: this.outFrames };
    if (this.outHashes.length) out.h = this.outHashes;
    this.outFrames = [];
    this.outHashes = [];
    return out;
  }

  /** Snapshot at the last flushed tick. Call flush() first so it lines up with the frames. */
  snapshot(): RaceSnapshot {
    return raceSnapshot(this.state);
  }

  results(raceNo: number, seats: readonly SeatInfo[]): RaceResults {
    const st = this.state;
    const track = st.config.track;
    // the sim ranks every seat when the race ends (finishers, then DNF); a race
    // stopped early (never in practice) ranks the rest the same way
    const rest = st.seals.filter((s) => !st.order.includes(s.seat)).sort((a, b) => sealMainS(track, b) - sealMainS(track, a) || a.seat - b.seat).map((s) => s.seat);
    const order = st.order.concat(rest);
    const ms = (tick: number) => Math.round(((tick + 1 - COUNTDOWN_TICKS) * 1000) / TICK_HZ);
    const rows: ResultRow[] = order.map((seat, i) => {
      const seal = st.seals[seat]!;
      const info = seats.find((x) => x.seat === seat);
      const isBot = this.setup.bots.includes(seat);
      const finishTick = seal.finishTick >= 0 ? seal.finishTick : null;
      return {
        place: i + 1,
        seat,
        name: info?.name ?? (isBot ? `Bot ${seat}` : `Seal ${seat}`),
        id: info?.id ?? null,
        isBot,
        finishTick,
        timeMs: finishTick === null ? null : ms(finishTick),
        fish: seal.fish,
        coins: seal.coins,
        loadout: info?.loadout ?? null,
        dnf: seal.finishTick < 0,
        auto: seal.autoTicks > 0,
        splitsMs: seal.splits.map((t) => (t >= 0 ? ms(t) : null)),
      };
    });
    return { raceNo, track: track.id, finishHash: this.finishHash ?? hashState(st), endTick: st.tick, rows };
  }
}
