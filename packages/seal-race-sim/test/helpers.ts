/** Shared test helpers. */
import {
  COUNTDOWN_TICKS,
  FP,
  botInputs,
  createRace,
  glacierRun,
  step,
  type InputEvent,
  type RaceState,
  type SealState,
  type TrackDef,
} from '../src/index.ts';

/** A race already past the countdown (first racing tick). */
export function racing(seats: number, seed = 7, track: TrackDef = glacierRun): RaceState {
  const st = createRace({ track, seats, seed });
  for (let i = 0; i < COUNTDOWN_TICKS; i++) step(st, []);
  return st;
}

export function seal(st: RaceState, seat: number): SealState {
  const x = st.seals[seat];
  if (x === undefined) throw new Error(`no seat ${seat}`);
  return x;
}

/** Put a seal somewhere, settled in a lane, with a speed. */
export function place(st: RaceState, seat: number, s: number, lane: number, v: number): void {
  const x = seal(st, seat);
  x.s = s;
  x.lane = lane;
  x.laneFrom = lane;
  x.laneT = FP;
  x.v = v;
  x.vFrac = 0;
}

/** Move every seal far from the action (past nothing, before the first item). */
export function parkAll(st: RaceState): void {
  for (const x of st.seals) place(st, x.seat, 1000, 0, 0);
}

export function act(st: RaceState, seat: number, action: InputEvent['action']): InputEvent {
  return { tick: st.tick, seat, action };
}

/** Run a full all-bot race, logging every input it applied. */
export function botRace(seats: number, seed: number, track: TrackDef = glacierRun): { st: RaceState; log: InputEvent[] } {
  const st = createRace({ track, seats, seed });
  const log: InputEvent[] = [];
  while (st.phase !== 'finished') {
    const ins: InputEvent[] = [];
    for (let s = 0; s < seats; s++) ins.push(...botInputs(st, s));
    log.push(...ins);
    step(st, ins);
  }
  return { st, log };
}

/** Small seeded integer PRNG (xorshift32) for fuzzing. */
export function prng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x;
  };
}
