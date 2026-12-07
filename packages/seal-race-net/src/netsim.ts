/**
 * The networked step: the one definition of "what happens at a tick" shared by
 * the server and every client. Humans' inputs come from the network; bot seats
 * are driven by the sim's deterministic botInputs, computed from the state, so
 * they never cross the wire.
 */
import { botInputs, createRace, hashState, step, tracks } from '@kasseal/seal-race-sim';
import type { InputEvent, RaceConfig, RaceState, TrackId } from '@kasseal/seal-race-sim';

export interface NetRaceSetup {
  readonly track: TrackId;
  readonly seed: number;
  readonly seats: number;
  readonly bots: readonly number[];
}

/**
 * The sim config of a networked race. Every seat that is not a bot is a
 * person's seat (`humans`), which turns on the race-ending rules: the finish
 * window after the first human, AFK auto-drive, DNF (RULES.FINISH_WINDOW_TICKS…).
 */
export function netConfig(setup: NetRaceSetup): RaceConfig {
  const humans: number[] = [];
  for (let s = 0; s < setup.seats; s++) if (!setup.bots.includes(s)) humans.push(s);
  return { track: tracks[setup.track], seats: setup.seats, seed: setup.seed, humans };
}

/** Every input for the state's current tick: the humans' (stamped with this tick), then each bot's. */
export function netInputs(state: RaceState, humans: readonly InputEvent[], bots: readonly number[]): InputEvent[] {
  const out: InputEvent[] = [];
  for (const h of humans) out.push(h.tick === state.tick ? h : { tick: state.tick, seat: h.seat, action: h.action });
  for (const seat of bots) for (const b of botInputs(state, seat)) out.push(b);
  return out;
}

/** Step one tick with these humans plus the bots; returns every input applied (for the log). */
export function netStep(state: RaceState, humans: readonly InputEvent[], bots: readonly number[]): InputEvent[] {
  const inputs = netInputs(state, humans, bots);
  step(state, inputs);
  return inputs;
}

/**
 * Re-run a networked race from its human input log. Returns the final state,
 * its hash, and the expanded log (humans + bots) that the sim's own `replay`
 * reproduces bit for bit.
 */
export function replayNet(
  config: RaceConfig,
  bots: readonly number[],
  humanLog: readonly InputEvent[],
  maxTicks = 1_000_000,
): { state: RaceState; hash: string; log: InputEvent[] } {
  const byTick = new Map<number, InputEvent[]>();
  for (const inp of humanLog) {
    const l = byTick.get(inp.tick);
    if (l) l.push(inp);
    else byTick.set(inp.tick, [inp]);
  }
  const state = createRace(config);
  const log: InputEvent[] = [];
  while (state.phase !== 'finished' && state.tick < maxTicks) {
    for (const i of netStep(state, byTick.get(state.tick) ?? [], bots)) log.push(i);
  }
  return { state, hash: hashState(state), log };
}
