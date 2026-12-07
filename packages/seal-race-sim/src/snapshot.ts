/**
 * Copies of a race state, for rollback (copy the confirmed state, re-simulate
 * a few ticks) and for sending the authoritative state over the network.
 *
 * Every copy is generic over the state's fields (spread copies of each seal and
 * mover), so a scalar field added to SealState later is carried along without
 * a change here; array fields (SealState.splits) are copied explicitly. The config (and its track) is never copied: it is shared, and a
 * snapshot is always restored against the same config.
 */
import { pickupWords } from './types.ts';
import type { DropState, MoverState, ProjectileState, RaceConfig, RaceEvent, RacePhase, RaceState, SealState } from './types.ts';

/** A race state without its config: plain JSON (integers, booleans, short strings). */
export interface RaceSnapshot {
  readonly tick: number;
  readonly phase: RacePhase;
  readonly seals: readonly SealState[];
  readonly claimed: readonly number[];
  readonly claimedAt: readonly number[];
  readonly order: readonly number[];
  readonly events: readonly RaceEvent[];
  readonly movers: readonly MoverState[];
  /** Absent in snapshots from before the race-ending rules: -1. */
  readonly firstHumanFinish?: number;
  /** Interaction pack; absent in older snapshots (empty / zero). */
  readonly drops?: readonly DropState[];
  readonly snowballs?: readonly ProjectileState[];
  readonly nextId?: number;
  readonly trainStreak?: readonly number[];
  readonly knockAt?: readonly number[];
  /** Catch-up fish and coins; absent in older snapshots (nothing taken). */
  readonly catchupTaken?: readonly number[];
  readonly coinTaken?: readonly number[];
  /** DAG storm; absent in older snapshots (-1: not yet). */
  readonly stormTick?: number;
}

/** A deep copy that shares only the config. Stepping the copy never touches the original. */
export function cloneRace(state: RaceState): RaceState {
  return {
    config: state.config,
    tick: state.tick,
    phase: state.phase,
    seals: state.seals.map((x) => ({ ...x, splits: x.splits.slice() })),
    claimed: state.claimed.slice(),
    claimedAt: state.claimedAt.slice(),
    order: state.order.slice(),
    firstHumanFinish: state.firstHumanFinish,
    events: state.events.slice(),
    movers: state.movers.map((m) => ({ ...m })),
    drops: state.drops.map((d) => ({ ...d })),
    snowballs: state.snowballs.map((p) => ({ ...p })),
    nextId: state.nextId,
    trainStreak: state.trainStreak.slice(),
    knockAt: state.knockAt.slice(),
    catchupTaken: state.catchupTaken.slice(),
    coinTaken: state.coinTaken.slice(),
    stormTick: state.stormTick,
  };
}

/**
 * Overwrite `dst` with `src` in place, keeping the identity of `dst`, its seal
 * objects and its arrays (renderers may hold references to them). Both must be
 * states of the same config.
 */
export function copyRaceInto(dst: RaceState, src: RaceState): RaceState {
  if (dst.config !== src.config && dst.config.track !== src.config.track) throw new Error('copyRaceInto: different races');
  dst.tick = src.tick;
  dst.phase = src.phase;
  if (dst.seals.length !== src.seals.length) throw new Error('copyRaceInto: seat count differs');
  for (let i = 0; i < src.seals.length; i++) {
    const d = dst.seals[i]!;
    const keep = d.splits;
    Object.assign(d, src.seals[i]!);
    // keep dst's own splits array (never share one with src)
    keep.length = 0;
    for (const sp of src.seals[i]!.splits) keep.push(sp);
    d.splits = keep;
  }
  dst.claimed.length = 0;
  for (const c of src.claimed) dst.claimed.push(c);
  dst.claimedAt.length = 0;
  for (const c of src.claimedAt) dst.claimedAt.push(c);
  dst.order.length = 0;
  for (const o of src.order) dst.order.push(o);
  dst.firstHumanFinish = src.firstHumanFinish;
  dst.events = src.events.slice();
  dst.drops = src.drops.map((d) => ({ ...d }));
  dst.snowballs = src.snowballs.map((p) => ({ ...p }));
  dst.nextId = src.nextId;
  dst.trainStreak.length = 0;
  for (const v of src.trainStreak) dst.trainStreak.push(v);
  dst.knockAt.length = 0;
  for (const v of src.knockAt) dst.knockAt.push(v);
  dst.catchupTaken.length = 0;
  for (const v of src.catchupTaken) dst.catchupTaken.push(v);
  dst.coinTaken.length = 0;
  for (const v of src.coinTaken) dst.coinTaken.push(v);
  dst.stormTick = src.stormTick;
  if (dst.movers.length !== src.movers.length) {
    dst.movers = src.movers.map((m) => ({ ...m }));
  } else {
    for (let i = 0; i < src.movers.length; i++) Object.assign(dst.movers[i]!, src.movers[i]!);
  }
  return dst;
}

/** The state as a JSON-safe snapshot (a deep copy). */
export function raceSnapshot(state: RaceState): RaceSnapshot {
  const c = cloneRace(state);
  return { tick: c.tick, phase: c.phase, seals: c.seals, claimed: c.claimed, claimedAt: c.claimedAt, order: c.order, firstHumanFinish: c.firstHumanFinish, events: c.events, movers: c.movers, drops: c.drops, snowballs: c.snowballs, nextId: c.nextId, trainStreak: c.trainStreak, knockAt: c.knockAt, catchupTaken: c.catchupTaken, coinTaken: c.coinTaken, stormTick: c.stormTick };
}

const SEAL_END_DEFAULTS: Pick<
  SealState,
  | 'idleTicks' | 'afk' | 'auto' | 'autoTicks' | 'dnf' | 'snowball' | 'mark' | 'markTicks' | 'knocks' | 'streakRewards' | 'slingFrom' | 'slingAt'
  | 'trainCooldown' | 'trainMaxLeft' | 'trainRepeat' | 'trainLastLeader' | 'trainLastAt' | 'catchup' | 'catchupFish' | 'coins' | 'coinTicks' | 'dashTicks' | 'trick' | 'airDir' | 'trickKind' | 'land' | 'airMax' | 'combo' | 'trickTicks' | 'trickDur' | 'stormCharge' | 'stormBoost' | 'stormGrant'
> = {
  idleTicks: 0, afk: false, auto: false, autoTicks: 0, dnf: false, snowball: 0, mark: -1, markTicks: 0, knocks: 0, streakRewards: 0, slingFrom: -1, slingAt: -1,
  trainCooldown: 0, trainMaxLeft: 0, trainRepeat: 0, trainLastLeader: -1, trainLastAt: -1, catchup: 0, catchupFish: 0, coins: 0, coinTicks: 0, dashTicks: 0, trick: 0, airDir: 0, trickKind: 0, land: 0, airMax: 0, combo: 0, trickTicks: 0, trickDur: 0, stormCharge: 0, stormBoost: false, stormGrant: 0,
};

/** A state from a snapshot taken of a race with this config (deep copy; the snapshot is not kept). */
export function restoreRace(config: RaceConfig, snap: RaceSnapshot): RaceState {
  if (snap.seals.length !== config.seats) throw new RangeError(`snapshot has ${snap.seals.length} seats, config ${config.seats}`);
  if (snap.claimed.length !== config.track.items.length) throw new RangeError('snapshot claims do not match the track');
  return {
    config,
    tick: snap.tick,
    phase: snap.phase,
    // seals from a snapshot before the race-ending rules lack those fields: their defaults
    seals: snap.seals.map((x) => ({ ...SEAL_END_DEFAULTS, ...x, splits: x.splits.slice() })),
    claimed: snap.claimed.slice(),
    // a snapshot from before fish respawn existed has no claimedAt: no fish is due back
    claimedAt: snap.claimedAt?.slice() ?? snap.claimed.map(() => -1),
    order: snap.order.slice(),
    firstHumanFinish: snap.firstHumanFinish ?? -1,
    events: snap.events.slice(),
    movers: snap.movers.map((m) => ({ ...m })),
    drops: (snap.drops ?? []).map((d) => ({ ...d })),
    snowballs: (snap.snowballs ?? []).map((p) => ({ ...p })),
    nextId: snap.nextId ?? 0,
    trainStreak: snap.trainStreak?.slice() ?? Array.from({ length: config.seats * config.seats }, () => 0),
    knockAt: snap.knockAt?.slice() ?? Array.from({ length: config.seats * config.seats }, () => -1),
    catchupTaken: snap.catchupTaken?.slice() ?? Array.from({ length: config.seats * pickupWords(config.track.catchupFish?.length ?? 0) }, () => 0),
    coinTaken: snap.coinTaken?.slice() ?? Array.from({ length: config.seats * pickupWords(config.track.coins?.length ?? 0) }, () => 0),
    stormTick: snap.stormTick ?? -1,
  };
}
