/**
 * Fixed-timestep race loop.
 *
 * The simulation advances in whole ticks at TICK_HZ (60 Hz) no matter how fast
 * the screen refreshes: real time is added to an accumulator and drained one
 * tick at a time. The renderer then draws a blend of the last two ticks
 * (alpha = leftover / tick length), so motion is smooth at 30, 60 or 144 fps
 * while the result stays a pure function of (config, inputs).
 */
import {
  FP, SEATS, TICK_HZ, botInputs, branchOf, createRace, expertInputs, hashState, sealMainS, step, tracks,
} from './sim';
import type { InputEvent, MoverState, RaceConfig, RaceEvent, RaceState, SealAnim, TrackId } from './sim';
import type { Loadout } from '@kasseal/seal-race-net';
import { clearInput, drainInput } from './input';
import { tickEnds } from './inputTiming.ts';
import { ROUTE_BASE } from '../render/trackPath';

/**
 * The local player's seat. 0 offline; a networked race sets it (setPlayerSeat)
 * before its scene mounts. A live binding: read it at use time, never copy it
 * into a module-level constant.
 */
export let PLAYER_SEAT = 0;
export function setPlayerSeat(seat: number): void {
  PLAYER_SEAT = seat;
}
/** Nameplate for every non-player seat: bots are test-only. */
export { BOT_LABEL } from './sim';
export const DT = 1 / TICK_HZ;
/** Never try to catch up more than this many ticks in one frame (tab was hidden). */
const MAX_STEPS_PER_FRAME = 8;

/**
 * Test mode (`?autopilot=1`): the player's seal is driven by the sim's expert
 * driver as well as the keyboard. Used for automated screenshot runs and demos;
 * the HUD shows a clear AUTOPILOT tag while it is on.
 */
export const AUTOPILOT = typeof location !== 'undefined' && new URLSearchParams(location.search).get('autopilot') === '1';

function moversOf(st: RaceState): readonly MoverState[] {
  return st.movers;
}

export type EventListener = (events: readonly RaceEvent[], state: RaceState) => void;

export class RaceRunner {
  readonly config: RaceConfig;
  readonly state: RaceState;
  readonly seats: number;
  /** Interpolation endpoints, metres and lane floats (0..4). */
  readonly prevS: Float64Array;
  readonly curS: Float64Array;
  readonly prevLane: Float64Array;
  readonly curLane: Float64Array;
  readonly initialS: Float64Array;
  /** Route of each seat at the last two ticks (0 = main track). */
  readonly prevRoute: Int8Array;
  readonly curRoute: Int8Array;
  /** Presentation timers (seconds of race time) per seat. */
  readonly lastBump: Float64Array;
  readonly bumpDir: Int8Array;
  /** Race time of each seat's last hop (Space). */
  readonly lastHop: Float64Array;
  /** Full input log: the race can be replayed from (config, inputLog). */
  readonly inputLog: InputEvent[] = [];
  running = false;
  /** Last interpolation alpha (for components that render outside the seal pass). */
  alphaHint = 1;
  readonly moverItems: number[];
  readonly prevMoverX: Float64Array;
  readonly curMoverX: Float64Array;
  /** hashState at the tick the sim declared the race finished (the result). */
  finishHash: string | null = null;
  protected acc = 0;
  protected listeners: EventListener[] = [];

  /** `init` lets a networked runner bring its own config and (predicted) state. */
  constructor(seed: number, trackId: TrackId = 'glacier-run', init?: { config: RaceConfig; state: RaceState }) {
    // the player's seat is the human one: the sim's race-ending rules (finish
    // window, AFK auto-drive, DNF) apply offline too (NET)
    this.config = init?.config ?? { track: tracks[trackId], seats: offlineRace.seats, seed, humans: [PLAYER_SEAT] };
    this.state = init?.state ?? createRace(this.config);
    this.seats = this.state.seals.length;
    const n = this.seats;
    this.prevS = new Float64Array(n);
    this.curS = new Float64Array(n);
    this.prevLane = new Float64Array(n);
    this.curLane = new Float64Array(n);
    this.initialS = new Float64Array(n);
    this.prevRoute = new Int8Array(n);
    this.curRoute = new Int8Array(n);
    this.lastBump = new Float64Array(n).fill(-99);
    this.bumpDir = new Int8Array(n);
    this.lastHop = new Float64Array(n).fill(-99);
    const movers = moversOf(this.state);
    this.moverItems = movers.map((m) => m.item);
    this.prevMoverX = new Float64Array(movers.length);
    this.curMoverX = new Float64Array(movers.length);
    this.snapshot(this.curS, this.curLane);
    this.prevMoverX.set(this.curMoverX);
    this.prevS.set(this.curS);
    this.prevLane.set(this.curLane);
    this.initialS.set(this.curS);
    clearInput();
  }

  get time(): number {
    return this.state.tick * DT;
  }

  onEvents(fn: EventListener): () => void {
    this.listeners.push(fn);
    return () => { this.listeners = this.listeners.filter((f) => f !== fn); };
  }

  /** Feed real elapsed time; returns the interpolation alpha in [0, 1). */
  advance(dtSec: number): number {
    if (!this.running) return 1;
    this.acc += Math.min(dtSec, 0.25);
    let steps = 0;
    // each tick takes the key presses made before its own wall-clock end (the 30 fps mode steps 2 ticks
    // per frame: a press in the first half of the frame lands on the first tick, as at 60 fps); the last
    // tick of the frame takes everything left
    const ends = tickEnds(performance.now(), this.acc, DT, MAX_STEPS_PER_FRAME);
    while (this.acc >= DT && steps < MAX_STEPS_PER_FRAME) {
      const end = ends[steps];
      this.tickOnce(end === undefined || end === Infinity ? undefined : end);
      this.acc -= DT;
      steps++;
    }
    if (steps === MAX_STEPS_PER_FRAME) this.acc = 0;
    this.alphaHint = this.acc / DT;
    return this.alphaHint;
  }

  /** Results/labels: display name of a seat. */
  seatName(seat: number): string {
    return seat === PLAYER_SEAT ? 'You' : `Bot ${seat}`;
  }

  /** True for seats driven by the test bots. */
  isBotSeat(seat: number): boolean {
    return seat !== PLAYER_SEAT;
  }

  /** The seat's cosmetic loadout (networked races), or null. */
  loadoutOf(_seat: number): Loadout | null {
    return null;
  }

  /** Shift the interpolation endpoints before a step. */
  protected beginTick(): void {
    this.prevS.set(this.curS);
    this.prevLane.set(this.curLane);
    this.prevRoute.set(this.curRoute);
    this.prevMoverX.set(this.curMoverX);
  }

  /** After a step: new endpoints, route bridging, presentation timers; `fire` = notify event listeners. */
  protected endTick(fire = true): void {
    const st = this.state;
    this.snapshot(this.curS, this.curLane);
    this.bridgeRoutes();
    if (fire) this.fireEvents(st.events);
  }

  /** Per-seat bump/hop timers and the event listeners for a list of events. */
  protected fireEvents(events: readonly RaceEvent[]): void {
    const st = this.state;
    const t = this.time;
    for (const ev of events) {
      if (ev.type === 'hop') this.lastHop[ev.seat] = t;
      if (ev.type === 'bump') {
        this.lastBump[ev.by] = t;
        const by = st.seals[ev.by]!;
        this.bumpDir[ev.by] = by.lane > by.laneFrom ? 1 : -1;
      }
    }
    if (events.length) for (const fn of this.listeners) fn(events, st);
  }

  /** Re-read both interpolation endpoints from the state (after a rollback replaced it). */
  protected resetEndpoints(): void {
    this.snapshot(this.curS, this.curLane);
    this.prevS.set(this.curS);
    this.prevLane.set(this.curLane);
    this.prevRoute.set(this.curRoute);
    this.prevMoverX.set(this.curMoverX);
  }

  /** `before`: take only the key presses made at or before this time (performance.now() ms). */
  private tickOnce(before?: number): void {
    this.beginTick();
    const st = this.state;
    // every input (human and bot) is stamped with the tick it is applied at, so
    // replay(config, inputLog) reproduces this race exactly
    const inputs: InputEvent[] = drainInput(before).map((a) => ({ tick: st.tick, seat: PLAYER_SEAT, action: a }));
    if (AUTOPILOT) { inputs.push(...expertInputs(st, PLAYER_SEAT)); (window as unknown as { __sealSt?: unknown }).__sealSt = st; } // test mode: state for checks
    for (let seat = 0; seat < this.seats; seat++) {
      if (seat !== PLAYER_SEAT) inputs.push(...botInputs(st, seat));
    }
    for (const i of inputs) this.inputLog.push(i);
    const wasFinished = st.phase === 'finished';
    step(st, inputs);
    if (!wasFinished && st.phase === 'finished') this.finishHash = hashState(st);
    this.endTick();
  }

  /**
   * A seal that changed route this tick: express its previous distance on the
   * new route (a branch's frames follow the main track before and after it), so
   * the interpolation never jumps between the main track and a branch.
   */
  protected bridgeRoutes(): void {
    const track = this.config.track;
    for (let i = 0; i < this.seats; i++) {
      const a = this.prevRoute[i]!, b = this.curRoute[i]!;
      if (a === b) continue;
      if (b > 0) {
        const br = branchOf(track, b);
        const prevMain = a > 0 ? this.prevS[i]! - a * ROUTE_BASE : this.prevS[i]!;
        if (br) this.prevS[i] = b * ROUTE_BASE + (prevMain - br.fromS / 1000);
      } else {
        const br = branchOf(track, a);
        if (br) this.prevS[i] = br.toS / 1000 + (this.prevS[i]! - a * ROUTE_BASE - br.length / 1000);
      }
    }
  }

  protected snapshot(s: Float64Array, lane: Float64Array): void {
    for (const seal of this.state.seals) {
      // on a branch: route-virtual distance (trackPath.routeS), drawn on the branch's own frames
      this.curRoute[seal.seat] = seal.route;
      s[seal.seat] = seal.route > 0 ? seal.route * ROUTE_BASE + seal.s / 1000 : seal.s / 1000;
      lane[seal.seat] = seal.laneFrom + ((seal.lane - seal.laneFrom) * seal.laneT) / FP;
    }
    const movers = moversOf(this.state);
    for (let i = 0; i < this.curMoverX.length; i++) this.curMoverX[i] = (movers[i]?.laneX ?? 0) / FP;
  }

  /** Interpolated distance (m) and lane float for a seat. */
  sAt(seat: number, alpha: number): number {
    return this.prevS[seat]! + (this.curS[seat]! - this.prevS[seat]!) * alpha;
  }


  laneAt(seat: number, alpha: number): number {
    return this.prevLane[seat]! + (this.curLane[seat]! - this.prevLane[seat]!) * alpha;
  }

  /** Index into the movers list for an item id, or -1 if it does not move. */
  moverIndex(itemId: number): number {
    return this.moverItems.indexOf(itemId);
  }

  /** Interpolated lane position (0..4, fractional) of a mover. */
  moverLane(i: number, alpha: number): number {
    return this.prevMoverX[i]! + (this.curMoverX[i]! - this.prevMoverX[i]!) * alpha;
  }

  anim(seat: number): SealAnim {
    return this.state.seals[seat]!.anim;
  }

  /** Live ranking: finishers in finish order, then by distance. */
  ranking(): number[] {
    const st = this.state;
    // over: the sim ranked every seat (finishers, then DNF by distance)
    if (st.phase === 'finished' && st.order.length === st.seals.length) return st.order.slice();
    const finished = st.order.slice();
    // main-track-equivalent distance: on a branch seal.s is branch progress
    const track = st.config.track;
    const rest = st.seals.filter((s) => s.finishTick < 0).sort((a, b) => sealMainS(track, b) - sealMainS(track, a) || a.seat - b.seat).map((s) => s.seat);
    return finished.concat(rest);
  }
}

let current: RaceRunner | null = null;

/**
 * LOBBY (bot count): seats of the next offline race, 1..SEATS = you + the bots the
 * practice lobby's host picked. Set by the lobby right before the race mounts; SEATS by default.
 */
export const offlineRace = { seats: SEATS };

/** A networked race installs a factory while its scene should run (src/net); null = the offline runner. */
export type RunnerFactory = (seed: number, trackId: TrackId) => RaceRunner;
let factory: RunnerFactory | null = null;
export function setRunnerFactory(f: RunnerFactory | null): void {
  factory = f;
}

export function newRunner(seed: number, trackId: TrackId = 'glacier-run'): RaceRunner {
  if (!factory) PLAYER_SEAT = 0;
  current = factory ? factory(seed, trackId) : new RaceRunner(seed, trackId);
  return current;
}

export function getRunner(): RaceRunner | null {
  return current;
}
