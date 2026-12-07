/**
 * State hash and replay. The hash covers everything result-affecting: tick,
 * phase and every seal's integer fields (plus booleans and anim as small
 * integers, including its route and armed dive), the claims and the finish order. Config is not hashed: a replay
 * is always checked against the same config.
 */
import { fnvInt, fnvStart } from './hash.ts';
import { RULES } from './rules.ts';
import { createRace, step } from './sim.ts';
import { COUNTDOWN_TICKS, type InputEvent, type RaceConfig, type RaceState, type SealAnim, type TrainState } from './types.ts';

const PHASES = ['countdown', 'racing', 'finished'] as const;
const TRAIN_STATES: readonly TrainState[] = ['none', 'ready', 'linking', 'linked', 'slingshot', 'cooling'];
const ANIMS: readonly SealAnim[] = ['ready', 'slide', 'boost', 'bump', 'spin', 'dive', 'victory'];

/** FNV-1a 32-bit over the state's integers, as 8 hex digits. */
export function hashState(state: RaceState): string {
  let h = fnvStart();
  h = fnvInt(h, state.tick);
  h = fnvInt(h, PHASES.indexOf(state.phase));
  h = fnvInt(h, state.seals.length);
  for (const x of state.seals) {
    h = fnvInt(h, x.seat);
    h = fnvInt(h, x.s);
    h = fnvInt(h, x.v);
    h = fnvInt(h, x.vFrac);
    h = fnvInt(h, x.lane);
    h = fnvInt(h, x.laneFrom);
    h = fnvInt(h, x.laneT);
    h = fnvInt(h, x.queuedDir);
    h = fnvInt(h, x.charges);
    h = fnvInt(h, x.chargeProgress);
    h = fnvInt(h, x.boostTicksLeft);
    h = fnvInt(h, x.boostTicksTotal);
    h = fnvInt(h, x.stunTicks);
    h = fnvInt(h, x.slickTicks);
    h = fnvInt(h, x.steerDelay);
    h = fnvInt(h, x.airTicks);
    h = fnvInt(h, x.bumpTicks);
    h = fnvInt(h, x.fish);
    h = fnvInt(h, x.hopCooldown);
    h = fnvInt(h, x.hopAir ? 1 : 0);
    h = fnvInt(h, x.trainHeld ? 1 : 0);
    h = fnvInt(h, x.trainWith);
    h = fnvInt(h, TRAIN_STATES.indexOf(x.trainState));
    h = fnvInt(h, x.trainTicks);
    h = fnvInt(h, x.trainDelay);
    h = fnvInt(h, x.slingTicks);
    h = fnvInt(h, x.slingCooldown);
    h = fnvInt(h, x.trainCooldown);
    h = fnvInt(h, x.trainMaxLeft);
    h = fnvInt(h, x.trainRepeat);
    h = fnvInt(h, x.trainLastLeader);
    h = fnvInt(h, x.trainLastAt);
    h = fnvInt(h, x.snowball);
    h = fnvInt(h, x.mark);
    h = fnvInt(h, x.markTicks);
    h = fnvInt(h, x.knocks);
    h = fnvInt(h, x.streakRewards);
    h = fnvInt(h, x.slingFrom);
    h = fnvInt(h, x.slingAt);
    h = fnvInt(h, x.finishTick);
    h = fnvInt(h, ANIMS.indexOf(x.anim));
    h = fnvInt(h, x.route);
    h = fnvInt(h, x.diveArm);
    h = fnvInt(h, x.checkpoint);
    h = fnvInt(h, x.splits.length);
    for (const sp of x.splits) h = fnvInt(h, sp);
    h = fnvInt(h, x.idleTicks);
    h = fnvInt(h, x.afk ? 1 : 0);
    h = fnvInt(h, x.auto ? 1 : 0);
    h = fnvInt(h, x.autoTicks);
    h = fnvInt(h, x.dnf ? 1 : 0);
    h = fnvInt(h, x.catchup);
    h = fnvInt(h, x.catchupFish);
    h = fnvInt(h, x.coins);
    h = fnvInt(h, x.coinTicks);
    h = fnvInt(h, x.dashTicks);
    h = fnvInt(h, x.trick);
    h = fnvInt(h, x.airDir);
    h = fnvInt(h, x.trickKind);
    h = fnvInt(h, x.land);
    h = fnvInt(h, x.airMax);
    h = fnvInt(h, x.combo);
    h = fnvInt(h, x.trickTicks);
    h = fnvInt(h, x.trickDur);
    h = fnvInt(h, x.stormCharge);
    h = fnvInt(h, x.stormBoost ? 1 : 0);
    h = fnvInt(h, x.stormGrant);
  }
  h = fnvInt(h, state.claimed.length);
  for (const c of state.claimed) h = fnvInt(h, c);
  for (const c of state.claimedAt) h = fnvInt(h, c);
  h = fnvInt(h, state.order.length);
  for (const o of state.order) h = fnvInt(h, o);
  h = fnvInt(h, state.firstHumanFinish);
  h = fnvInt(h, state.drops.length);
  for (const d of state.drops) for (const v of [d.id, d.route, d.s, d.lane, d.parts, d.expires, d.from]) h = fnvInt(h, v);
  h = fnvInt(h, state.snowballs.length);
  for (const p of state.snowballs) for (const v of [p.id, p.seat, p.route, p.s, p.laneX, p.dLaneX, p.v, p.ticksLeft]) h = fnvInt(h, v);
  h = fnvInt(h, state.nextId);
  for (const v of state.trainStreak) h = fnvInt(h, v);
  for (const v of state.knockAt) h = fnvInt(h, v);
  h = fnvInt(h, state.catchupTaken.length);
  for (const v of state.catchupTaken) h = fnvInt(h, v);
  h = fnvInt(h, state.stormTick);
  h = fnvInt(h, state.coinTaken.length);
  for (const v of state.coinTaken) h = fnvInt(h, v);
  h = fnvInt(h, state.movers.length);
  for (const m of state.movers) {
    h = fnvInt(h, m.item);
    h = fnvInt(h, m.s);
    h = fnvInt(h, m.laneX);
  }
  return h.toString(16).padStart(8, '0');
}

/** Ticks after which any race is over (countdown + hard cap + 1). */
export const MAX_RACE_TICKS = COUNTDOWN_TICKS + RULES.HARD_CAP_TICKS + 1;

/**
 * Re-run a race: createRace, then step with the inputs grouped by their tick,
 * until finished or maxTicks. An input log must record each input with the
 * tick it was applied at (the state's tick when step ran), which is what the
 * live loop does when it stamps inputs with `state.tick`.
 */
export function replay(
  config: RaceConfig,
  inputs: readonly InputEvent[],
  maxTicks: number = MAX_RACE_TICKS,
): { state: RaceState; hash: string } {
  const byTick = new Map<number, InputEvent[]>();
  for (const inp of inputs) {
    const list = byTick.get(inp.tick);
    if (list === undefined) byTick.set(inp.tick, [inp]);
    else list.push(inp);
  }
  const state = createRace(config);
  while (state.phase !== 'finished' && state.tick < maxTicks) {
    step(state, byTick.get(state.tick) ?? []);
  }
  return { state, hash: hashState(state) };
}
