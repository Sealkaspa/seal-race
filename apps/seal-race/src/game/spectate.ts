/**
 * Spectating after your own finish. The race goes on until
 * everyone is in, the finish window closes or the hard cap; meanwhile the camera
 * follows another seal through the chase camera's view override
 * (frameShared.viewS / viewLat, which Camera, Track and CanyonEnv already honour).
 *
 * Default target: the unfinished human furthest along (the one you most likely
 * want to watch), else the leader of the unfinished seals. ←/→ cycle through
 * the unfinished seals in race order. A watched seal that finishes hands over to
 * the default target again.
 */
import { COUNTDOWN_TICKS, RULES, TICK_HZ, sealMainS } from './sim';
import type { RaceState } from './sim';
import { frameShared } from '../render/shared';
import { PLAYER_SEAT, getRunner } from './loop';
import type { RaceRunner } from './loop';

let target = -1;
let manual = false;
let active = false;

/** True while the local seal has finished and the race is still running. */
export function spectating(): boolean {
  return active;
}

/** The seat the camera follows while spectating, or -1. */
export function spectateTarget(): number {
  return active ? target : -1;
}

function unfinishedInOrder(runner: RaceRunner): number[] {
  const st = runner.state;
  return runner.ranking().filter((s) => st.seals[s]!.finishTick < 0);
}

function defaultTarget(runner: RaceRunner): number {
  const order = unfinishedInOrder(runner);
  const human = order.find((s) => !runner.isBotSeat(s) && s !== PLAYER_SEAT);
  return human ?? order[0] ?? -1;
}

/** ←/→ while spectating: watch the next / previous unfinished seal. Returns true when it used the key. */
export function spectateKey(dir: -1 | 1): boolean {
  const runner = getRunner();
  if (!active || !runner) return false;
  const order = unfinishedInOrder(runner);
  if (order.length === 0) return true;
  const i = order.indexOf(target);
  target = order[(i < 0 ? 0 : i + dir + order.length) % order.length]!;
  manual = true;
  return true;
}

/** Call once per frame after the runner advanced and before the camera runs. */
/** Seconds the camera stays on the player after it finishes. */
const FINISH_HOLD = 2.8; // the finish shot (render/cameraShots.ts) holds 2 s and blends back over 0.6 s first

export function updateSpectate(runner: RaceRunner): void {
  const st = runner.state;
  const me = st.seals[PLAYER_SEAT];
  // the player's own seal first: it crosses under the arch and slides down the run-out for FINISH_HOLD seconds before
  // the view moves to the racers still out there (it cut to a bot on the very frame of the finish)
  const want = st.phase === 'racing' && me !== undefined && me.finishTick >= 0 && st.tick - me.finishTick >= FINISH_HOLD * TICK_HZ;
  if (!want) {
    if (active) {
      active = false;
      target = -1;
      manual = false;
      frameShared.viewS = NaN;
      frameShared.viewLat = 0;
    }
    return;
  }
  active = true;
  const t = target >= 0 ? st.seals[target] : undefined;
  if (!t || t.finishTick >= 0) {
    target = defaultTarget(runner);
    manual = false;
  } else if (!manual) {
    // keep following the best default as the field reshuffles, but only switch
    // when another human overtakes it (bots shuffle too often to chase)
    const d = defaultTarget(runner);
    if (d >= 0 && d !== target && !runner.isBotSeat(d) && runner.isBotSeat(target)) target = d;
  }
  if (target < 0) return;
  // the seal's drawn position from the last frame (Seals writes it every frame)
  frameShared.viewS = frameShared.s[target] ?? NaN;
  frameShared.viewLat = frameShared.lat[target] ?? 0;
}

/** Seconds until the race ends by rule (finish window or hard cap), or -1 before the window opens. */
export function raceEndsIn(st: RaceState): number {
  if (st.phase !== 'racing') return -1;
  const cap = COUNTDOWN_TICKS + RULES.HARD_CAP_TICKS;
  const windowEnd = st.firstHumanFinish >= 0 ? st.firstHumanFinish + RULES.FINISH_WINDOW_TICKS : Infinity;
  const end = Math.min(cap, windowEnd);
  // the cap is shown only in its last 30 s
  if (!Number.isFinite(windowEnd) && cap - st.tick > RULES.FINISH_WINDOW_TICKS) return -1;
  return Math.max(0, (end - st.tick) / TICK_HZ);
}

/** Main-track metres still to go for a seat (for the standings list). */
export function metresToGo(st: RaceState, seat: number): number {
  const seal = st.seals[seat]!;
  return Math.max(0, (st.config.track.length - sealMainS(st.config.track, seal)) / 1000);
}
