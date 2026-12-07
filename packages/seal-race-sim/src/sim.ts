/**
 * The race step: the referee. Integers only, fixed order, no hidden state.
 *
 * Order inside one racing tick (this order is part of the rules, because a
 * different order would give a different result):
 *   1. Inputs, sorted canonically (seat asc, then the order of `Action`),
 *      duplicates dropped. Lane changes and Belly Bumps resolve here, one
 *      seat at a time, so a lower seat's bump happens before a higher seat
 *      acts (same-tick mutual bumps: the lower seat wins).
 *   2. Catch-up levels, then drafting and Seal Train
 *      links, from positions at the start of the tick.
 *   3. Physics per seal, seat asc: timers, speed, lane progress (and a queued
 *      lane change), movement, items crossed, finish line. Fish crossed this
 *      tick are then settled together: earliest exact crossing wins, ties
 *      by seat.
 *   4. Finishers of this tick get places by their exact crossing time
 *      (compared by cross-multiplication, no division), ties by seat.
 *   5. Tick advances; the race ends when all have finished or at the hard cap.
 *   6. Anim fields refreshed for the renderer; movers moved to the new tick.
 *
 * Rolling items move on a schedule of the tick alone (moverLaneX), so their
 * position never depends on what the seals do. A seal crossing a mover during
 * tick t is checked against the mover's position at tick t.
 *
 * Routes (Ice Canyon): a seal is on route 0 (the main track) or on a branch
 * (TrackDef.branches). Its `s` is measured along its own route. Movement in a
 * tick walks the route: crossing a branch's fromS on the main track switches
 * onto the branch (a waterfall by lane, a dive only if armed), reaching a
 * branch's end puts it back on the main track at toS. Items, bumps, drafting
 * and the Seal Train only ever involve the seal's own route.
 */
import { botInputs } from './bots.ts';
import { floorDiv, hashInts } from './hash.ts';
import { RULES } from './rules.ts';
import {
  ACCEL_SCALE,
  COUNTDOWN_TICKS,
  FP,
  LANES,
  SEATS,
  TICK_HZ,
  CHARGES_START,
  PICKUP_BITS,
  pickupWords,
  type Action,
  type InputEvent,
  type MoverState,
  type RaceConfig,
  type RaceState,
  type SealState,
  type SealStats,
  type RouteKind,
  type SeatPickup,
  type TrackBranch,
  type TrackDef,
  type TrackItem,
  type TrackSection,
} from './types.ts';

/** Canonical action order (the order listed in the `Action` type). */
export const ACTION_ORDER: readonly Action[] = ['left', 'right', 'boost', 'dive', 'hop', 'train-on', 'train-off', 'throw'];

/** Server-made actions: never a seat's own press (none at the moment: every action is a seat's own). */
export function isServerAction(_a: Action): boolean {
  return false;
}

/** v1: every seal has the same stats. Weight decides bumps once stats differ. */
export const DEFAULT_STATS: SealStats = { weight: 100, grip: 100, accel: 100, luck: 100 };

/** Stats of a seal. v1: the same for everyone; a seal asset may change this later. */
export function statsOf(_seal: SealState): SealStats {
  return DEFAULT_STATS;
}

/** Salts keep the different uses of the seed hash independent of each other. */
const SALT_SPAWN = 0x5ea1;

/** The lane a seal counts as being in: the one it is more than half way into. */
export function effectiveLane(seal: SealState): number {
  return seal.laneT * 2 < FP ? seal.laneFrom : seal.lane;
}

/**
 * Lateral position (lane * FP) of a rolling item at `tick`: a triangle wave
 * between roll.fromLane and roll.toLane. Static items: their first lane.
 */
export function moverLaneX(item: TrackItem, tick: number): number {
  const r = item.roll;
  if (r === undefined) return (item.lanes[0] ?? 0) * FP;
  const half = Math.trunc(r.period / 2);
  const p = (((tick + r.phase) % r.period) + r.period) % r.period;
  const span = (r.toLane - r.fromLane) * FP;
  const k = p < half ? p : r.period - p;
  return r.fromLane * FP + Math.trunc((span * k) / half);
}

/** Lateral position of a seal, lane * FP, following its lane change. */
export function sealLaneX(seal: SealState): number {
  return seal.laneFrom * FP + (seal.lane - seal.laneFrom) * seal.laneT;
}

function buildMovers(track: TrackDef, tick: number): MoverState[] {
  const out: MoverState[] = [];
  for (const item of track.items) if (item.roll !== undefined) out.push({ item: item.id, s: item.s, laneX: moverLaneX(item, tick) });
  return out;
}

function refreshMovers(state: RaceState): void {
  const items = state.config.track.items;
  for (const m of state.movers) {
    const item = items[m.item];
    if (item !== undefined) m.laneX = moverLaneX(item, state.tick);
  }
}

/** The branch for route id `route` (> 0), or undefined for the main track / an unknown id. */
export function branchOf(track: TrackDef, route: number): TrackBranch | undefined {
  if (route <= 0) return undefined;
  return track.branches?.[route - 1];
}

/** Kind of route `route`: 'main' for 0 (or an unknown id). */
export function routeKindOf(track: TrackDef, route: number): RouteKind {
  return branchOf(track, route)?.kind ?? 'main';
}

/** Lowest and highest lane usable on a route (main: 0..LANES-1). */
export function routeLaneRange(track: TrackDef, route: number): { lo: number; hi: number } {
  const b = branchOf(track, route);
  if (b === undefined) return { lo: 0, hi: LANES - 1 };
  return { lo: b.lanes[0] ?? 0, hi: b.lanes[b.lanes.length - 1] ?? 0 };
}

/** Lanes usable at distance `s` of a route: the route's lanes. */
export function laneRangeAt(track: TrackDef, route: number, _s: number): { lo: number; hi: number } {
  return routeLaneRange(track, route);
}

/** Length of a route, mm (main: the track length). */
export function routeLength(track: TrackDef, route: number): number {
  return branchOf(track, route)?.length ?? track.length;
}

/**
 * Main-track-equivalent distance of progress `s` along `route`: on a branch,
 * fromS + s * (toS - fromS) / length (integer), so a seal half way through a
 * tunnel ranks as half way between the hole and the exit. On the main track
 * it is `s` itself. For ranking and the HUD; the physics uses route-local s.
 */
export function routeMainS(track: TrackDef, route: number, s: number): number {
  const b = branchOf(track, route);
  if (b === undefined) return s;
  const clamped = s < 0 ? 0 : s > b.length ? b.length : s;
  return b.fromS + Math.trunc((clamped * (b.toS - b.fromS)) / b.length);
}

/** Main-track-equivalent distance of a seal (see routeMainS). */
export function sealMainS(track: TrackDef, seal: SealState): number {
  return routeMainS(track, seal.route, seal.s);
}

/** Everything the renderer needs to place a seal on its route. */
export interface SealRouteInfo {
  /** Route id (0 = main). */
  readonly id: number;
  readonly kind: RouteKind;
  /** Progress along the route, mm (= seal.s). */
  readonly s: number;
  /** Main-track-equivalent distance, mm. */
  readonly mainS: number;
  /** Route length, mm. */
  readonly length: number;
  /** Main-track anchors: where the route leaves and rejoins (main: 0 and length). */
  readonly fromS: number;
  readonly toS: number;
}

export function sealRoute(track: TrackDef, seal: SealState): SealRouteInfo {
  const b = branchOf(track, seal.route);
  return {
    id: b === undefined ? 0 : b.id,
    kind: b === undefined ? 'main' : b.kind,
    s: seal.s,
    mainS: sealMainS(track, seal),
    length: b === undefined ? track.length : b.length,
    fromS: b === undefined ? 0 : b.fromS,
    toS: b === undefined ? track.length : b.toS,
  };
}

/** Split checkpoints of a track, main-track mm: the start of every section after the first. Cached; tracks are immutable. */
const checkpointCache = new WeakMap<TrackDef, readonly number[]>();

export function checkpointsOf(track: TrackDef): readonly number[] {
  let cps = checkpointCache.get(track);
  if (cps === undefined) {
    const out: number[] = [];
    let a = 0;
    track.sections.forEach((sec, i) => {
      if (i > 0) out.push(a);
      a += sec.length;
    });
    cps = Object.freeze(out);
    checkpointCache.set(track, cps);
  }
  return cps;
}

/** Items of each route, in s order (route 0 first). Cached per track; tracks are immutable. */
const routeItemCache = new WeakMap<TrackDef, readonly (readonly TrackItem[])[]>();

export function routeItems(track: TrackDef, route: number): readonly TrackItem[] {
  let lists = routeItemCache.get(track);
  if (lists === undefined) {
    const out: TrackItem[][] = [[]];
    for (const b of track.branches ?? []) out[b.id] = [];
    for (const item of track.items) out[item.route ?? 0]?.push(item);
    for (const l of out) l?.sort((a, b) => (a.s !== b.s ? a.s - b.s : a.id - b.id));
    lists = out;
    routeItemCache.set(track, lists);
  }
  return lists[route] ?? [];
}

/** Catch-up fish or Kaspa coins. */
export type PickupKind = 'catchup' | 'coin';

/** The per-seat pickups of a kind on a track (TrackDef.catchupFish / coins). */
export function trackPickups(track: TrackDef, kind: PickupKind): readonly SeatPickup[] {
  return (kind === 'coin' ? track.coins : track.catchupFish) ?? [];
}

/** Per-seat pickups of each route, in s order. Cached per track and kind; tracks are immutable. */
const pickupCache = { catchup: new WeakMap<TrackDef, readonly (readonly SeatPickup[])[]>(), coin: new WeakMap<TrackDef, readonly (readonly SeatPickup[])[]>() };

export function routePickups(track: TrackDef, kind: PickupKind, route: number): readonly SeatPickup[] {
  let lists = pickupCache[kind].get(track);
  if (lists === undefined) {
    const out: SeatPickup[][] = [[]];
    for (const b of track.branches ?? []) out[b.id] = [];
    for (const p of trackPickups(track, kind)) out[p.route ?? 0]?.push(p);
    for (const l of out) l?.sort((a, b) => (a.s !== b.s ? a.s - b.s : a.id - b.id));
    lists = out;
    pickupCache[kind].set(track, lists);
  }
  return lists[route] ?? [];
}

/** True when `seat` has taken pickup `id` of `kind` (each seal takes each one once). */
export function pickupTaken(state: RaceState, kind: PickupKind, seat: number, id: number): boolean {
  const bits = kind === 'coin' ? state.coinTaken : state.catchupTaken;
  const w = pickupWords(trackPickups(state.config.track, kind).length);
  const word = bits[seat * w + Math.trunc(id / PICKUP_BITS)] ?? 0;
  return ((word >>> (id % PICKUP_BITS)) & 1) === 1;
}

function markPickup(state: RaceState, kind: PickupKind, seat: number, id: number): void {
  const bits = kind === 'coin' ? state.coinTaken : state.catchupTaken;
  const w = pickupWords(trackPickups(state.config.track, kind).length);
  const k = seat * w + Math.trunc(id / PICKUP_BITS);
  bits[k] = ((bits[k] ?? 0) | (1 << (id % PICKUP_BITS))) >>> 0;
}

/**
 * Is catch-up fish `fish` there for `seat` now: its tier is within the seat's
 * catch-up level and the seat has not taken it yet. (What the renderer draws
 * for the player and what the bots steer for.)
 */
export function catchupVisible(state: RaceState, seat: number, fish: SeatPickup): boolean {
  const seal = state.seals[seat];
  if (seal === undefined || seal.catchup <= 0) return false;
  return (fish.tier ?? 1) <= seal.catchup && !pickupTaken(state, 'catchup', seat, fish.id);
}

/**
 * Catch-up level of every seal from the start-of-tick positions
 * (RULES.CATCHUP_*): 0 for the front half by race position
 * (always the leader) and for finishers; otherwise by the gap behind the
 * leader. Race position: by main-track distance, ties by seat, finishers first.
 */
function updateCatchup(state: RaceState): void {
  const track = state.config.track;
  const seals = state.seals;
  const n = seals.length;
  const levels = RULES.CATCHUP_LEVELS;
  const mainS = seals.map((x) => (x.finishTick >= 0 ? track.length + 1 : Math.min(sealMainS(track, x), track.length)));
  let lead = 0;
  for (const m of mainS) if (m > lead) lead = m;
  const front = Math.ceil(n / 2);
  // not before the leader has covered CATCHUP_FROM_PCT % of the track (the best racer always wins)
  const early = lead * 100 < track.length * RULES.CATCHUP_FROM_PCT;
  const lastThird = lead * 3 >= track.length * 2;
  for (const seal of seals) {
    seal.catchup = 0;
    if (levels <= 0 || early || seal.finishTick >= 0) continue;
    const mine = mainS[seal.seat] ?? 0;
    let ahead = 0;
    for (const o of seals) {
      const m = mainS[o.seat] ?? 0;
      if (m > mine || (m === mine && o.seat < seal.seat)) ahead++;
    }
    if (ahead < front) continue;
    const gap = (lead > track.length ? track.length : lead) - mine;
    if (lastThird && gap < RULES.CATCHUP_CLEAR_GAP) continue; // within about a boost of 1st in the last third
    const lv = Math.trunc((gap * levels) / RULES.CATCHUP_FULL_GAP);
    seal.catchup = lv < 0 ? 0 : lv > levels ? levels : lv;
  }
}

/** Main-track distance used for ranking: a finisher counts as past the line. */
function rankS(track: TrackDef, x: SealState): number {
  return x.finishTick >= 0 ? track.length + 1 : Math.min(sealMainS(track, x), track.length);
}

/**
 * Final sprint DAG storm (RULES.STORM_*): fires once when
 * the leader starts a tick within STORM_DIST of the finish; every seal of the
 * back half still racing and at least STORM_MIN_GAP behind gets one storm
 * charge (lost if already full).
 */
function updateStorm(state: RaceState, t: number): void {
  if (state.stormTick >= 0 || RULES.STORM_DIST <= 0) return;
  const track = state.config.track;
  const seals = state.seals;
  const ms = seals.map((x) => rankS(track, x));
  let lead = 0;
  for (const m of ms) if (m > lead) lead = m;
  if (lead < track.length - RULES.STORM_DIST) return;
  state.stormTick = t;
  state.events.push({ type: 'storm', tick: t });
  const front = Math.ceil(seals.length / 2);
  const leadS = lead > track.length ? track.length : lead;
  for (const seal of seals) {
    if (seal.finishTick >= 0) continue;
    const mine = ms[seal.seat] ?? 0;
    let ahead = 0;
    for (const o of seals) {
      const m = ms[o.seat] ?? 0;
      if (m > mine || (m === mine && o.seat < seal.seat)) ahead++;
    }
    if (ahead < front || leadS - mine < RULES.STORM_MIN_GAP) continue;
    if (seal.charges >= RULES.CHARGES_MAX) {
      seal.stormGrant = 2;
      state.events.push({ type: 'storm-charge', tick: t, seat: seal.seat, kept: false });
      continue;
    }
    seal.charges += 1;
    seal.stormCharge = 1;
    seal.stormGrant = 1;
    state.events.push({ type: 'storm-charge', tick: t, seat: seal.seat, kept: true });
  }
}

/**
 * Per-seat pickups `seal` crosses in (a, end] on its current route: catch-up
 * fish (if visible to it) and coins. Generous lanes as fish. No contention:
 * every seal takes its own, so no settling is needed.
 */
function crossSeatPickups(state: RaceState, seal: SealState, a: number, end: number, wasAir: boolean, t: number): void {
  const track = state.config.track;
  const eff = effectiveLane(seal);
  const inLane = (p: SeatPickup): boolean => p.lane === eff || p.lane === seal.lane || p.lane === seal.laneFrom;
  if (!wasAir && seal.catchup > 0) {
    for (const p of routePickups(track, 'catchup', seal.route)) {
      if (p.s > end) break;
      if (p.s <= a || !inLane(p) || !catchupVisible(state, seal.seat, p)) continue;
      markPickup(state, 'catchup', seal.seat, p.id);
      seal.catchupFish += 1;
      seal.fish += 1;
      addCharge(seal, RULES.FISH_PARTS);
      state.events.push({ type: 'catchup-fish', tick: t, seat: seal.seat, item: p.id });
    }
  }
  for (const p of routePickups(track, 'coin', seal.route)) {
    if (p.s > end) break;
    if (p.s <= a || (p.air === true) !== wasAir || !inLane(p) || pickupTaken(state, 'coin', seal.seat, p.id)) continue;
    markPickup(state, 'coin', seal.seat, p.id);
    seal.coins += 1;
    seal.coinTicks = RULES.COIN_TICKS; // the glide starts next tick; a line's next coin restarts it
    state.events.push({ type: 'coin', tick: t, seat: seal.seat, coin: p.id });
  }
}

/** Spawn order: a seeded Fisher-Yates shuffle of slot indices. perm[seat] = slot. */
export function spawnOrder(seed: number, slots: number): number[] {
  const perm: number[] = [];
  for (let i = 0; i < slots; i++) perm.push(i);
  for (let i = slots - 1; i > 0; i--) {
    const j = hashInts(seed, i, SALT_SPAWN) % (i + 1);
    const a = perm[i] ?? 0;
    perm[i] = perm[j] ?? 0;
    perm[j] = a;
  }
  return perm;
}

export function createRace(config: RaceConfig): RaceState {
  const { track, seats, seed } = config;
  if (!Number.isSafeInteger(seats) || seats < 1 || seats > SEATS) {
    throw new RangeError(`seats must be an integer 1..${SEATS}, got ${seats}`);
  }
  if (!Number.isSafeInteger(seed)) throw new RangeError(`seed must be a safe integer, got ${seed}`);
  if (track.spawnSlots.length < seats) throw new RangeError(`track ${track.id} has only ${track.spawnSlots.length} spawn slots`);
  (track.branches ?? []).forEach((b, i) => {
    if (b.id !== i + 1 || b.length <= 0 || b.toS <= b.fromS || b.lanes.length < 1) {
      throw new RangeError(`track ${track.id}: bad branch ${i + 1}`);
    }
  });
  for (const h of config.humans ?? []) {
    if (!Number.isSafeInteger(h) || h < 0 || h >= seats) throw new RangeError(`humans: seat ${h} is not in 0..${seats - 1}`);
  }
  for (const kind of ['catchup', 'coin'] as const) {
    trackPickups(track, kind).forEach((p, i) => {
      if (p.id !== i || (p.route ?? 0) < 0 || (p.route ?? 0) > (track.branches?.length ?? 0) || (kind === 'catchup' && ((p.tier ?? 0) < 1 || (p.tier ?? 0) > RULES.CATCHUP_LEVELS && RULES.CATCHUP_LEVELS > 0))) {
        throw new RangeError(`track ${track.id}: bad ${kind} pickup ${i}`);
      }
    });
  }

  const perm = spawnOrder(seed, track.spawnSlots.length);
  const seals: SealState[] = [];
  for (let seat = 0; seat < seats; seat++) {
    const slot = track.spawnSlots[perm[seat] ?? seat];
    if (slot === undefined) throw new RangeError('spawn slot missing');
    seals.push({
      seat,
      s: slot.s,
      v: 0,
      lane: slot.lane,
      laneFrom: slot.lane,
      laneT: FP,
      charges: CHARGES_START,
      chargeProgress: 0,
      boostTicksLeft: 0,
      boostTicksTotal: 0,
      boostTicks: 0,
      stunTicks: 0,
      fish: 0,
      hopCooldown: 0,
      hopAir: false,
      trainWith: -1,
      finishTick: -1,
      anim: 'ready',
      vFrac: 0,
      queuedDir: 0,
      slickTicks: 0,
      steerDelay: 0,
      airTicks: 0,
      bumpTicks: 0,
      trainHeld: false,
      trainState: 'none',
      trainTicks: 0,
      trainDelay: 0,
      slingTicks: 0,
      slingCooldown: 0,
      trainCooldown: 0,
      trainMaxLeft: 0,
      trainRepeat: 0,
      trainLastLeader: -1,
      trainLastAt: -1,
      snowball: 0,
      mark: -1,
      markTicks: 0,
      knocks: 0,
      streakRewards: 0,
      slingFrom: -1,
      slingAt: -1,
      route: 0,
      diveArm: -1,
      checkpoint: 0,
      splits: checkpointsOf(track).map(() => -1),
      idleTicks: 0,
      afk: false,
      auto: false,
      autoTicks: 0,
      dnf: false,
      catchup: 0,
      catchupFish: 0,
      coins: 0,
      coinTicks: 0,
      dashTicks: 0,
      trick: 0,
      airDir: 0,
      trickKind: 0,
      land: 0,
      airMax: 0,
      combo: 0,
      trickTicks: 0,
      trickDur: 0,
      stormCharge: 0,
      stormBoost: false,
      stormGrant: 0,
    });
  }
  return {
    config,
    tick: 0,
    phase: 'countdown',
    seals,
    claimed: track.items.map(() => -1),
    claimedAt: track.items.map(() => -1),
    order: [],
    firstHumanFinish: -1,
    events: [],
    movers: buildMovers(track, 0),
    drops: [],
    snowballs: [],
    nextId: 0,
    trainStreak: Array.from({ length: seats * seats }, () => 0),
    knockAt: Array.from({ length: seats * seats }, () => -1),
    catchupTaken: Array.from({ length: seats * pickupWords(trackPickups(track, 'catchup').length) }, () => 0),
    coinTaken: Array.from({ length: seats * pickupWords(trackPickups(track, 'coin').length) }, () => 0),
    stormTick: -1,
  };
}


/** The revenge mark of a seat: the seat that bumped it last, or -1. */
export function markOf(state: RaceState, seat: number): number {
  return state.seals[seat]?.mark ?? -1;
}

/** Section lookup by distance; past the end it is the last section. */
function sectionAt(track: TrackDef, s: number): TrackSection | undefined {
  let start = 0;
  let last: TrackSection | undefined;
  for (const sec of track.sections) {
    last = sec;
    if (s < start + sec.length) return sec;
    start += sec.length;
  }
  return last;
}

export function isObstacle(item: TrackItem): boolean {
  return (
    item.kind === 'ice-block' ||
    item.kind === 'snowball' ||
    item.kind === 'log' ||
    item.kind === 'icicle' ||
    item.kind === 'boulder' ||
    item.kind === 'ice-chunk' ||
    item.kind === 'pillar'
  );
}

/** Sort inputs canonically, keep only valid seats and actions, drop duplicates. */
function canonicalInputs(inputs: readonly InputEvent[], seats: number): { seat: number; action: Action }[] {
  const seen = new Set<number>();
  const out: { seat: number; action: Action; key: number }[] = [];
  for (const inp of inputs) {
    const a = ACTION_ORDER.indexOf(inp.action);
    if (a < 0 || !Number.isSafeInteger(inp.seat) || inp.seat < 0 || inp.seat >= seats) continue;
    const key = inp.seat * ACTION_ORDER.length + a;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ seat: inp.seat, action: inp.action, key });
  }
  out.sort((x, y) => x.key - y.key);
  return out;
}

function canSteer(seal: SealState): boolean {
  return seal.finishTick < 0 && seal.stunTicks === 0 && (seal.airTicks === 0 || seal.hopAir);
}

function pct(v: number, p: number): number {
  return Math.trunc((v * p) / 100);
}

/**
 * Begin a lane change from a settled seal and resolve a Belly Bump against
 * the seal alongside in the target lane (nearest, then lowest seat).
 */
function startLaneChange(state: RaceState, mover: SealState, dir: number, bumped: boolean[], t: number): void {
  const target = mover.lane + dir;
  mover.laneFrom = mover.lane;
  mover.lane = target;
  mover.laneT = 0;
  mover.queuedDir = 0;

  let victim: SealState | undefined;
  let bestD = 0;
  for (const other of state.seals) {
    // Airborne seals, and seals still reeling from a bump (bumpTicks > 0), cannot be bumped.
    if (other === mover || other.finishTick >= 0 || other.airTicks > 0 || other.bumpTicks > 0) continue;
    if (other.trainWith === mover.seat || mover.trainWith === other.seat) continue; // a linked pair never bumps each other
    if (other.route !== mover.route) continue; // other routes are out of reach (underwater, behind the waterfall)
    if (other.lane !== target) continue;
    const d = Math.abs(other.s - mover.s);
    if (d >= RULES.BUMP_RANGE) continue;
    if (victim === undefined || d < bestD) {
      victim = other;
      bestD = d;
    }
  }
  if (victim === undefined) return;

  // Mass decides; with equal weights (all of v1) the mover wins. A lighter
  // mover would bounce back to its own lane instead.
  if (statsOf(mover).weight < statsOf(victim).weight) {
    mover.lane = mover.laneFrom;
    mover.laneT = FP;
    return;
  }
  // Targeted bump (decided on the state before the shove): the bumper is
  // catching the victim and its nose has just reached the victim's flank.
  const ahead = victim.s - mover.s;
  const knock =
    ahead >= RULES.KNOCK_MIN_AHEAD &&
    mover.v >= victim.v + RULES.KNOCK_SPEED_EDGE &&
    victim.stunTicks === 0 &&
    mover.knocks < RULES.KNOCK_CAP &&
    victim.charges * RULES.CHARGE_PARTS + victim.chargeProgress >= RULES.KNOCK_PARTS &&
    knockReady(state.knockAt[mover.seat * state.seals.length + victim.seat] ?? -1, t);
  const shoveTo = target + dir;
  const range = laneRangeAt(state.config.track, victim.route, victim.s);
  if (shoveTo >= range.lo && shoveTo <= range.hi) {
    victim.laneFrom = victim.lane;
    victim.lane = shoveTo;
    victim.laneT = 0;
    victim.v = pct(victim.v, RULES.BUMP_SLOW_PCT);
  } else {
    // Pinned against the wall: it cannot move over, so it loses more speed.
    victim.v = pct(victim.v, RULES.BUMP_WALL_SLOW_PCT);
  }
  victim.vFrac = 0;
  victim.queuedDir = 0;
  victim.bumpTicks = RULES.BUMP_ANIM_TICKS;
  mover.bumpTicks = RULES.BUMP_ANIM_TICKS;
  bumped[victim.seat] = true;
  state.events.push({ type: 'bump', tick: t, by: mover.seat, target: victim.seat });

  if (knock) {
    removeParts(victim, RULES.KNOCK_PARTS);
    mover.knocks += 1;
    state.knockAt[mover.seat * state.seals.length + victim.seat] = t;
    const id = state.nextId++;
    const len = routeLength(state.config.track, victim.route);
    const s = victim.s + RULES.DROP_AHEAD < len ? victim.s + RULES.DROP_AHEAD : len - 1;
    state.drops.push({ id, route: victim.route, s, lane: victim.lane, parts: RULES.KNOCK_PARTS, expires: t + RULES.DROP_TICKS, from: victim.seat });
    state.events.push({ type: 'bump-knock', tick: t, by: mover.seat, target: victim.seat, drop: id });
  }
  // Revenge: bumping your mark back gives a mini-boost and clears the mark.
  if (mover.mark === victim.seat) {
    mover.mark = -1;
    mover.markTicks = 0;
    if (mover.stunTicks === 0 && mover.boostTicksLeft < RULES.REVENGE_BOOST_TICKS) {
      mover.boostTicksLeft = RULES.REVENGE_BOOST_TICKS;
      if (mover.boostTicksTotal < RULES.REVENGE_BOOST_TICKS) mover.boostTicksTotal = RULES.REVENGE_BOOST_TICKS;
    }
    state.events.push({ type: 'revenge', tick: t, seat: mover.seat, target: victim.seat });
  }
  // The victim marks whoever bumped it.
  victim.mark = mover.seat;
  victim.markTicks = RULES.MARK_TICKS;
}

/** A pair can knock again: never knocked (-1), or the cooldown has passed. */
function knockReady(at: number, t: number): boolean {
  return at < 0 || t - at >= RULES.KNOCK_PAIR_COOLDOWN;
}

/** Take `parts` charge parts away (the caller checked there are enough). */
function removeParts(seal: SealState, parts: number): void {
  const total = seal.charges * RULES.CHARGE_PARTS + seal.chargeProgress - parts;
  const left = total < 0 ? 0 : total;
  seal.charges = Math.trunc(left / RULES.CHARGE_PARTS);
  seal.chargeProgress = left - seal.charges * RULES.CHARGE_PARTS;
  if (seal.charges === 0) seal.stormCharge = 0;
}

function tryLane(state: RaceState, seal: SealState, dir: number, bumped: boolean[], t: number): void {
  if (!canSteer(seal) || bumped[seal.seat] === true) return;
  if (seal.diveArm >= 0) return; // committed to the dive hole's lane
  const { lo, hi } = laneRangeAt(state.config.track, seal.route, seal.s);
  if (seal.slickTicks > 0) {
    // Mirror ice: one lane only, after the slide-out delay; nothing queued behind it.
    const next = seal.lane + dir;
    if (seal.laneT < FP || seal.queuedDir !== 0 || seal.steerDelay > 0) return;
    if (next < lo || next > hi) return;
    seal.queuedDir = dir;
    seal.steerDelay = RULES.SLICK_STEER_DELAY;
    return;
  }
  if (seal.laneT < FP) {
    // Mid-change: queue at most one more step, if it stays on the track.
    const next = seal.lane + dir;
    if (seal.queuedDir === 0 && next >= lo && next <= hi) seal.queuedDir = dir;
    return;
  }
  const next = seal.lane + dir;
  if (next < lo || next > hi) return; // out of range (or off a narrow route): refused
  startLaneChange(state, seal, dir, bumped, t);
}

/**
 * In the air off a ramp the arrow keys are the tricks: left / right corkscrew, down backflip, up front flip (no boost in the air). Early enough (more than
 * TRICK_LATE_TICKS of air left) a trick pays a burst on landing; off a mega ramp more can follow (combos). Down in
 * the last LAND_WINDOW_TICKS of air sticks the landing instead. Space (hop) still does the barrel roll. True if the key was used up.
 */
const TRICK_KEY: Partial<Record<Action, number>> = { left: 1, right: 2, dive: 3, boost: 4 };
function airAction(state: RaceState, seal: SealState, action: Action, t: number): boolean {
  if (seal.airTicks <= 0 || seal.stunTicks > 0 || seal.hopAir) return false;
  const kind = TRICK_KEY[action];
  if (kind === undefined) return false;
  if (action === 'dive' && seal.airTicks <= RULES.LAND_WINDOW_TICKS) {
    // stick the landing (the last moment of air; earlier, down is the backflip)
    if (seal.land !== 0) return true;
    seal.land = 1;
    state.events.push({ type: 'stick', tick: t, seat: seal.seat, ok: true });
    return true;
  }
  // down just before the landing window, after a trick, when another trick could not finish spinning: the player means
  // to land, so it is ignored (it used to start a combo trick that always wiped out)
  if (action === 'dive' && seal.trick !== 0 && seal.airTicks < RULES.TRICK_SPIN_TICKS) return true;
  startTrick(state, seal, kind, t);
  return true;
}

/**
 * A trick key in the air: the first trick of the jump, or (off a mega ramp, once the last one has finished spinning)
 * the next one in the combo. Otherwise nothing.
 */
function startTrick(state: RaceState, seal: SealState, kind: number, t: number): void {
  if (seal.trickTicks > 0) return; // still spinning
  if (seal.trick === 0) {
    const ok = seal.airTicks > RULES.TRICK_LATE_TICKS;
    seal.trick = ok ? 1 : 2;
    seal.combo = ok ? 1 : 0;
    seal.trickDur = seal.trickTicks = Math.min(RULES.TRICK_SPIN_TICKS, seal.airTicks);
  } else {
    if (seal.trick !== 1 || seal.airMax < RULES.MEGA_AIR_TICKS || seal.combo >= RULES.COMBO_MAX) return;
    seal.combo += 1;
    seal.trickDur = seal.trickTicks = RULES.TRICK_SPIN_TICKS; // may not finish before landing: a wipeout
  }
  seal.trickKind = kind;
  state.events.push({ type: 'trick', tick: t, seat: seal.seat, ok: seal.trick === 1, kind, combo: seal.combo });
}

function applyAction(state: RaceState, seal: SealState, action: Action, bumped: boolean[], t: number): void {
  if (seal.finishTick >= 0) return;
  if (airAction(state, seal, action, t)) return;
  switch (action) {
    case 'left':
      tryLane(state, seal, -1, bumped, t);
      return;
    case 'right':
      tryLane(state, seal, 1, bumped, t);
      return;
    case 'boost':
      // Refused with no charge (the client can never add one; only fish do),
      // while a boost is running (a re-press is ignored: nothing queued,
      // nothing spent), and while stunned.
      if (seal.charges <= 0 || seal.boostTicksLeft > 0 || seal.stunTicks > 0) return;
      seal.charges -= 1;
      // the storm charge goes first; its boost can never carry the seal past 1st (physics)
      seal.stormBoost = seal.stormCharge > 0;
      seal.stormCharge = 0;
      seal.boostTicksLeft = RULES.BOOST_TICKS;
      seal.boostTicksTotal = RULES.BOOST_TICKS;
      state.events.push({ type: 'boost', tick: t, seat: seal.seat });
      return;
    case 'dive': {
      // Arms a dive only in a dive hole's lane, within DIVE_WINDOW before the
      // hole, on the main track. Anything else is refused (Glacier Run has no holes).
      if (seal.route !== 0 || seal.diveArm >= 0 || seal.stunTicks > 0 || seal.airTicks > 0) return;
      const lane = effectiveLane(seal);
      for (const b of state.config.track.branches ?? []) {
        if (b.kind !== 'dive' || b.lanes[0] !== lane) continue;
        const ahead = b.fromS - seal.s;
        if (ahead <= 0 || ahead > RULES.DIVE_WINDOW) continue;
        seal.diveArm = b.id;
        seal.queuedDir = 0;
        seal.steerDelay = 0;
        return;
      }
      return;
    }
    case 'hop': {
      // in the air off a ramp Space is the barrel roll trick: early enough pays a burst on landing
      if (seal.airTicks > 0) {
        if (seal.hopAir || seal.trick !== 0 || seal.stunTicks > 0) return;
        startTrick(state, seal, 0, t); // the barrel roll
        return;
      }
      if (seal.hopCooldown > 0 || seal.stunTicks > 0 || seal.route !== 0 && routeKindOf(state.config.track, seal.route) === 'dive') return;
      let air: number = RULES.HOP_TICKS;
      // a hop never comes down on what it jumps: long enough to land past it
      air = clearAir(state, seal, seal.s, air, seal.v, RULES.HOP_AIR_MAX, t);
      seal.airTicks = air;
      seal.airMax = air;
      seal.hopAir = true;
      seal.hopCooldown = RULES.HOP_COOLDOWN;
      state.events.push({ type: 'hop', tick: t, seat: seal.seat });
      return;
    }
    case 'train-on':
      seal.trainHeld = true;
      return;
    case 'throw': {
      // A held snowball, not spinning, not underwater.
      if (seal.snowball <= 0 || seal.stunTicks > 0 || routeKindOf(state.config.track, seal.route) === 'dive') return;
      seal.snowball -= 1;
      const steer = seal.laneT < FP ? (seal.lane > seal.laneFrom ? 1 : -1) : seal.queuedDir;
      const id = state.nextId++;
      state.snowballs.push({
        id,
        seat: seal.seat,
        route: seal.route,
        s: seal.s + RULES.THROW_START,
        laneX: sealLaneX(seal),
        dLaneX: Math.trunc((steer * FP) / RULES.THROW_TICKS),
        v: seal.v + RULES.THROW_SPEED,
        ticksLeft: RULES.THROW_TICKS,
      });
      state.events.push({ type: 'throw', tick: t, seat: seal.seat, id });
      return;
    }
    case 'train-off':
      // Releasing after a long enough link fires the slingshot (if it has recharged).
      slingshot(state, seal, t);
      seal.trainHeld = false;
      breakTrain(seal, t);
      return;
  }
}

/** A fish crossed this tick, waiting for the claim to be settled. */
interface FishClaim {
  readonly seal: SealState;
  readonly item: TrackItem;
  /** Distance the seal moved this tick after crossing the fish (larger = crossed earlier). */
  readonly past: number;
}

/**
 * The item effects when a seal crosses one of an item's lanes. Fish are not
 * taken here: they are collected and settled after every seal has moved, so
 * that when two seals reach one fish in the same tick the one that got there
 * first (exact crossing time) wins, and the lower seat on an exact tie.
 */
function crossItem(state: RaceState, seal: SealState, item: TrackItem, t: number, fish: FishClaim[], past: number): void {
  const eff = effectiveLane(seal);
  if (item.kind === 'fish' || item.kind === 'teal-fish' || item.kind === 'snowball-pickup') {
    // Generous for pickups: the lane it is leaving or arriving into both count.
    if (!item.lanes.includes(eff) && !item.lanes.includes(seal.lane) && !item.lanes.includes(seal.laneFrom)) return;
    if (state.claimed[item.id] !== -1) return;
    fish.push({ seal, item, past });
    return;
  }
  if (item.roll !== undefined) {
    // A rolling item hits where it is at this tick, against the seal's exact lateral position.
    if (Math.abs(sealLaneX(seal) - moverLaneX(item, t)) >= RULES.MOVER_HIT_HALF) return;
  } else if (!item.lanes.includes(eff)) {
    // Static hazards and surfaces use the lane the seal is mostly in.
    return;
  }
  if (isObstacle(item)) {
    if (seal.stunTicks > 0) return; // already spinning: no double hit
    seal.stunTicks = RULES.STUN_TICKS;
    seal.v = pct(seal.v, RULES.HIT_SLOW_PCT);
    seal.vFrac = 0;
    endBoost(seal); // a hit ends the running boost: the rest of it is lost
    seal.queuedDir = 0;
    seal.steerDelay = 0;
    state.events.push({ type: 'hit', tick: t, seat: seal.seat, item: item.id });
  } else if (item.kind === 'mirror-ice') {
    seal.slickTicks = RULES.SLICK_TICKS;
    if (seal.steerDelay === 0) seal.queuedDir = 0;
  } else if (item.kind === 'ramp' || item.kind === 'mega-ramp') {
    const base: number = item.kind === 'mega-ramp' ? RULES.MEGA_AIR_TICKS : RULES.AIR_TICKS;
    // faster flies further; it lands where this tick's move ends plus the flight (at the speed it leaves with), clear
    // of any obstacle there
    const air = rampAir(base, seal.v);
    seal.airTicks = clearAir(state, seal, item.s + past, air, seal.v + RULES.RAMP_BONUS, air + RULES.RAMP_CLEAR_MAX, t);
    seal.hopAir = false;
    seal.airMax = seal.airTicks;
    seal.combo = 0;
    seal.trickTicks = 0;
    seal.trickDur = 0;
    seal.v += RULES.RAMP_BONUS;
    seal.queuedDir = 0;
    seal.trick = 0;
    seal.airDir = 0;
    seal.trickKind = 0;
    seal.land = 0;
    state.events.push({ type: 'ramp', tick: t, seat: seal.seat, item: item.id });
  } else if (item.kind === 'dash') {
    seal.dashTicks = RULES.DASH_TICKS;
    state.events.push({ type: 'dash', tick: t, seat: seal.seat, item: item.id });
  }
}

/**
 * Air off a ramp (faster flies further): `base` ticks, plus up to RULES.RAMP_AIR_PCT % of it as the
 * launch speed `v` rises from MAX_V to BOOST_MAX_V (no more beyond). Integer, so every client agrees.
 */
export function rampAir(base: number, v: number): number {
  const span = RULES.BOOST_MAX_V - RULES.MAX_V;
  const over = v <= RULES.MAX_V ? 0 : v >= RULES.BOOST_MAX_V ? span : v - RULES.MAX_V;
  return base + Math.trunc((base * over * RULES.RAMP_AIR_PCT) / (span * 100));
}

/**
 * Footprint half length along the track (mm) of an obstacle as drawn (Items.tsx, props/ObstacleItems.tsx,
 * props/canyon.ts, props/logGlb.ts): what a landing must clear. 0: nothing a seal could land on.
 */
export function landHalf(item: TrackItem): number {
  switch (item.kind) {
    case 'snowball': return 870; // a 1.73 m ball
    case 'ice-block': return 800; // 1.24 m, turned up to 0.25 rad
    case 'ice-chunk': return 800; // ICE_CHUNK_SIZE 1.4 m
    case 'boulder': return 950; // 1.9 m with its side chunks, 2.05 m tall
    case 'log': return 350; // 0.69 m deep
    case 'icicle': return 400; // a fallen icicle, 0.78 m deep
    case 'pillar': return 1100; // a 1.5 m column, turned
    default: return 0;
  }
}

/** True if obstacle `item` lies across the seal's body at tick `t`: in a lane it covers (a rolling one: near it). */
function underSeal(item: TrackItem, seal: SealState, t: number): boolean {
  if (item.roll !== undefined) return Math.abs(sealLaneX(seal) - moverLaneX(item, t)) < RULES.MOVER_HIT_HALF + 300;
  return item.lanes.includes(seal.lane) || item.lanes.includes(seal.laneFrom);
}

/**
 * Where a seal coming down at `landS` (mm on its route) at tick `t` must land instead so that no obstacle is under
 * it: past every obstacle whose front face its middle has passed, by RULES.SEAL_HALF + LAND_CLEAR. An obstacle still
 * ahead of its middle is not cleared (it lands short and slides into it: the hop was too early). `landS` if clear.
 */
export function clearLanding(state: RaceState, seal: SealState, landS: number, t: number): number {
  let at = landS;
  for (const item of routeItems(state.config.track, seal.route)) {
    if (item.s > at + 2000) break; // items are in s order; no footprint is that long
    const half = landHalf(item);
    if (half === 0 || item.s - half >= at) continue;
    const clear = item.s + half + RULES.SEAL_HALF + RULES.LAND_CLEAR;
    if (at < clear && underSeal(item, seal, t)) at = clear;
  }
  return at;
}

/**
 * Air ticks for a flight of `air` ticks from `from` at speed `v`, run on just long enough (at most `max`) to land
 * clear of the obstacles there (clearLanding).
 */
function clearAir(state: RaceState, seal: SealState, from: number, air: number, v: number, max: number, t: number): number {
  const vv = v > 1 ? v : 1;
  const landS = from + vv * air;
  const at = clearLanding(state, seal, landS, t + air);
  if (at === landS) return air;
  const want = air + Math.trunc((at - landS + vv - 1) / vv);
  return want < max ? want : max;
}

/**
 * About to land this tick: if an obstacle would be under the seal (it steered over one, or its speed changed in the
 * air), the air runs on just long enough to land past it, within the flight's limit. True if it did.
 */
function extendLanding(state: RaceState, seal: SealState, t: number): boolean {
  const v = seal.v > 1 ? seal.v : 1;
  const landS = seal.s + v; // this tick's move is still in the air
  const at = clearLanding(state, seal, landS, t + 1);
  if (at === landS) return false;
  const base: number = seal.airMax < RULES.MEGA_AIR_TICKS ? RULES.AIR_TICKS : RULES.MEGA_AIR_TICKS;
  const cap = seal.hopAir ? RULES.HOP_AIR_MAX : rampAir(base, RULES.BOOST_MAX_V) + RULES.RAMP_CLEAR_MAX;
  const need = Math.trunc((at - landS + v - 1) / v);
  const extra = need < cap - seal.airMax ? need : cap - seal.airMax;
  if (extra <= 0) return false;
  seal.airTicks = extra;
  seal.airMax += extra;
  return true;
}

/** Leave a Seal Train link (the key stays as it is). */
function breakTrain(seal: SealState, t = -1): void {
  if (seal.trainWith >= 0) {
    // Any link that ends starts the relink cooldown and is remembered for the repeat rule.
    seal.trainCooldown = RULES.TRAIN_RELINK_COOLDOWN;
    seal.trainLastLeader = seal.trainWith;
    seal.trainLastAt = t;
  }
  seal.trainWith = -1;
  seal.trainTicks = 0;
  seal.trainDelay = 0;
  seal.trainMaxLeft = 0;
}

/** Slingshot off the current link (Shift released, or the link ran out), if long enough and recharged. */
function slingshot(state: RaceState, seal: SealState, t: number): void {
  if (seal.trainWith < 0 || seal.trainTicks < RULES.TRAIN_SLING_MIN || seal.slingCooldown > 0 || seal.stunTicks > 0) return;
  seal.slingTicks = RULES.SLING_TICKS;
  seal.slingCooldown = RULES.SLING_COOLDOWN;
  seal.slingFrom = seal.trainWith;
  seal.slingAt = t;
  state.events.push({ type: 'train-slingshot', tick: t, seat: seal.seat });
}

/** Link meter 0..1000 (per mille): how far the follower's bonus has ramped. */
export function trainMeter(seal: SealState): number {
  if (seal.trainWith < 0) return 0;
  return seal.trainTicks >= RULES.TRAIN_RAMP_TICKS ? 1000 : Math.trunc((seal.trainTicks * 1000) / RULES.TRAIN_RAMP_TICKS);
}

/**
 * The nearest seal a train can link to: on the same route, ahead by at most
 * `range`, within one lane, still racing and not spinning.
 */
export function trainCandidate(seals: readonly SealState[], seal: SealState, range: number): SealState | undefined {
  const lane = effectiveLane(seal);
  let best: SealState | undefined;
  let bestD = 0;
  for (const other of seals) {
    if (other === seal || other.finishTick >= 0 || other.route !== seal.route || other.stunTicks > 0) continue;
    const dl = effectiveLane(other) - lane;
    if (dl < -1 || dl > 1) continue;
    const d = other.s - seal.s;
    if (d <= 0 || d > range) continue;
    if (best === undefined || d < bestD) {
      best = other;
      bestD = d;
    }
  }
  return best;
}

/** End the running boost (hit, wipeout, finish line). */
function endBoost(seal: SealState): void {
  seal.boostTicksLeft = 0;
  seal.boostTicksTotal = 0;
  seal.stormBoost = false;
}

/**
 * Add `parts` charge sub-units (CHARGE_PARTS = one charge). Whole charges
 * carry over from the progress; at CHARGES_MAX the rest is lost and the
 * progress stays 0.
 */
function addCharge(seal: SealState, parts: number): void {
  const total = seal.charges * RULES.CHARGE_PARTS + seal.chargeProgress + parts;
  const max = RULES.CHARGES_MAX * RULES.CHARGE_PARTS;
  const capped = total > max ? max : total;
  seal.charges = Math.trunc(capped / RULES.CHARGE_PARTS);
  seal.chargeProgress = capped - seal.charges * RULES.CHARGE_PARTS;
}

/** Settle this tick's fish: per item the earliest crossing wins (ties: seat asc). */
function settleFish(state: RaceState, claims: FishClaim[], t: number): void {
  claims.sort((a, b) => {
    if (a.item.id !== b.item.id) return a.item.id - b.item.id;
    // Earlier crossing = further past the fish relative to speed: past / v larger.
    const lhs = b.past * a.seal.v;
    const rhs = a.past * b.seal.v;
    if (lhs !== rhs) return lhs - rhs;
    return a.seal.seat - b.seal.seat;
  });
  for (const { seal, item } of claims) {
    if (state.claimed[item.id] !== -1) continue; // first valid claim wins
    if (item.kind === 'snowball-pickup') {
      if (seal.snowball >= 1) continue; // one held at most: it stays for the next seal
      state.claimed[item.id] = seal.seat;
      state.claimedAt[item.id] = t;
      seal.snowball = 1;
      state.events.push({ type: 'pickup', tick: t, seat: seal.seat, item: item.id });
      continue;
    }
    state.claimed[item.id] = seal.seat;
    state.claimedAt[item.id] = t;
    seal.fish += 1;
    const teal = item.kind === 'teal-fish';
    addCharge(seal, teal ? RULES.CHARGE_PARTS : RULES.FISH_PARTS);
    if (teal && seal.stunTicks === 0 && seal.finishTick < 0 && seal.boostTicksLeft < RULES.TEAL_BOOST_TICKS) {
      // The free short boost; it never shortens one already running.
      seal.boostTicksLeft = RULES.TEAL_BOOST_TICKS;
      if (seal.boostTicksTotal < RULES.TEAL_BOOST_TICKS) seal.boostTicksTotal = RULES.TEAL_BOOST_TICKS;
    }
    state.events.push({ type: 'fish', tick: t, seat: seal.seat, item: item.id, teal });
  }
}

/**
 * Knocked-loose drops crossed this tick (a seal that stayed on the drop's
 * route and moved over it in its lane, generous as fish): earliest crossing
 * wins, ties by seat. A claimed drop is gone.
 */
function settleDrops(state: RaceState, prevS: readonly number[], prevRoute: readonly number[], t: number): void {
  if (state.drops.length === 0) return;
  const taken = new Set<number>();
  for (const d of state.drops) {
    let best: SealState | undefined;
    let bestPast = 0;
    for (const seal of state.seals) {
      const from = prevS[seal.seat] ?? seal.s;
      if (seal.route !== d.route || prevRoute[seal.seat] !== d.route || from === seal.s) continue;
      if (!(d.s > from && d.s <= seal.s)) continue;
      if (d.lane !== effectiveLane(seal) && d.lane !== seal.lane && d.lane !== seal.laneFrom) continue;
      if (seal.airTicks > 0) continue;
      const past = seal.s - d.s;
      // earlier crossing = past / v larger (cross-multiplied); ties: lower seat (seals are in seat order)
      if (best === undefined || past * best.v > bestPast * seal.v) {
        best = seal;
        bestPast = past;
      }
    }
    if (best === undefined) continue;
    taken.add(d.id);
    addCharge(best, d.parts);
    state.events.push({ type: 'drop-claim', tick: t, seat: best.seat, drop: d.id, parts: d.parts });
  }
  if (taken.size > 0) state.drops = state.drops.filter((d) => !taken.has(d.id));
}

/** "Thanks for the ride!": a slingshot that passes the seal that pulled it within THANKS_TICKS. */
function thanksForTheRide(state: RaceState, t: number): void {
  for (const seal of state.seals) {
    if (seal.slingFrom < 0) continue;
    const leader = state.seals[seal.slingFrom];
    if (leader === undefined || t - seal.slingAt > RULES.THANKS_TICKS || (seal.finishTick >= 0 && leader.finishTick >= 0)) {
      seal.slingFrom = -1;
      seal.slingAt = -1;
      continue;
    }
    const track = state.config.track;
    if (sealMainS(track, seal) > sealMainS(track, leader)) {
      addCharge(leader, RULES.THANKS_PARTS);
      state.events.push({ type: 'train-thanks', tick: t, seat: seal.seat, leader: leader.seat });
      seal.slingFrom = -1;
      seal.slingAt = -1;
    }
  }
}

/** Move the snowballs in flight (creation order); each hits the first seal in its path, or falls at the end. */
function flySnowballs(state: RaceState, t: number): void {
  if (state.snowballs.length === 0) return;
  const track = state.config.track;
  const gone = new Set<number>();
  for (const p of state.snowballs) {
    const a = p.s;
    const b = a + p.v;
    const range = laneRangeAt(track, p.route, p.s);
    const x = p.laneX + p.dLaneX;
    p.laneX = x < range.lo * FP ? range.lo * FP : x > range.hi * FP ? range.hi * FP : x;
    let target: SealState | undefined;
    for (const seal of state.seals) {
      if (seal.seat === p.seat || seal.finishTick >= 0 || seal.route !== p.route || seal.airTicks > 0) continue;
      if (seal.s <= a - RULES.SNOW_HIT_LEN || seal.s > b) continue;
      if (Math.abs(sealLaneX(seal) - p.laneX) >= RULES.MOVER_HIT_HALF) continue;
      if (target === undefined || seal.s < target.s) target = seal;
    }
    if (target !== undefined) {
      if (target.stunTicks === 0) {
        target.stunTicks = RULES.SNOW_STUN_TICKS;
        target.v = pct(target.v, RULES.SNOW_SLOW_PCT);
        target.vFrac = 0;
        target.queuedDir = 0;
        target.steerDelay = 0;
      }
      state.events.push({ type: 'snow-hit', tick: t, seat: p.seat, target: target.seat, id: p.id });
      gone.add(p.id);
      continue;
    }
    p.s = b;
    p.ticksLeft -= 1;
    if (p.ticksLeft <= 0 || p.s >= routeLength(track, p.route)) {
      state.events.push({ type: 'snow-miss', tick: t, seat: p.seat, id: p.id });
      gone.add(p.id);
    }
  }
  if (gone.size > 0) state.snowballs = state.snowballs.filter((p) => !gone.has(p.id));
}

/** Put a seal settled into one lane (on entering or leaving a route). */
function settleLane(seal: SealState, lane: number): void {
  seal.lane = lane;
  seal.laneFrom = lane;
  seal.laneT = FP;
  seal.queuedDir = 0;
  seal.steerDelay = 0;
}

/**
 * Move a seal `v` mm along its route this tick, switching routes where it
 * passes a branch point, and cross the items of each route it is on, in
 * order. With no branches this is exactly `s += v` plus crossing the items
 * in (prevS, s].
 */
function moveAlongRoutes(state: RaceState, seal: SealState, wasAir: boolean, t: number, fish: FishClaim[], wasHop = false): void {
  const track = state.config.track;
  const branches = track.branches ?? [];
  const total = seal.v;
  let used = 0; // distance already walked this tick
  let a = seal.s;
  let b = seal.s + total;
  for (let guard = 0; guard <= branches.length + 1; guard++) {
    let switchAt = -1;
    let next: TrackBranch | undefined;
    const cur = branchOf(track, seal.route);
    if (cur === undefined) {
      // Main track: the first branch point crossed in (a, b] that this seal takes.
      const eff = effectiveLane(seal);
      for (const br of branches) {
        if (br.fromS <= a || br.fromS > b) continue;
        if (switchAt >= 0 && br.fromS >= switchAt) continue;
        const takes = br.kind === 'dive' ? seal.diveArm === br.id && br.lanes[0] === eff
          : br.kind === 'crack' ? br.lanes.includes(eff) && seal.boostTicksLeft > 0 // smash through the cracked wall
          : br.lanes.includes(eff);
        if (br.kind === 'dive' && seal.diveArm === br.id && !takes) seal.diveArm = -1; // passed the hole out of its lane
        if (!takes) continue;
        switchAt = br.fromS;
        next = br;
      }
    } else if (b >= cur.length) {
      switchAt = cur.length;
    }
    const end = switchAt >= 0 ? switchAt : b;
    if (!wasAir || wasHop) {
      for (const item of routeItems(track, seal.route)) {
        if (item.s > end) break;
        // in the air nothing is crossed, but a hop is too low for a pillar: a hop into one hits it
        if (item.s > a && (!wasAir || item.kind === 'pillar')) crossItem(state, seal, item, t, fish, total - (used + item.s - a));
      }
    }
    crossSeatPickups(state, seal, a, end, wasAir, t);
    if (switchAt < 0) {
      seal.s = b;
      return;
    }
    used += switchAt - a;
    const rest = b - switchAt;
    if (cur === undefined && next !== undefined) {
      // Onto the branch.
      seal.route = next.id;
      seal.diveArm = -1;
      settleLane(seal, effectiveLane(seal));
      state.events.push(
        next.kind === 'dive'
          ? { type: 'dive', tick: t, seat: seal.seat, route: next.id }
          : { type: 'shortcut', tick: t, seat: seal.seat, route: next.id, enter: true },
      );
      a = 0;
      b = rest;
    } else if (cur !== undefined) {
      // Back onto the main track at the rejoin point.
      seal.route = 0;
      settleLane(seal, effectiveLane(seal));
      state.events.push(
        cur.kind === 'dive'
          ? { type: 'surface', tick: t, seat: seal.seat, route: cur.id }
          : { type: 'shortcut', tick: t, seat: seal.seat, route: cur.id, enter: false },
      );
      a = cur.toS;
      b = cur.toS + rest;
    }
    seal.s = a;
  }
  seal.s = b;
}

export function step(state: RaceState, inputs: readonly InputEvent[]): RaceState {
  state.events = [];
  if (state.phase === 'finished') return state;
  const t = state.tick;

  if (state.phase === 'countdown') {
    // Inputs are ignored on the grid.
    state.tick = t + 1;
    if (state.tick >= COUNTDOWN_TICKS) {
      state.phase = 'racing';
      state.events.push({ type: 'start', tick: state.tick });
      for (const seal of state.seals) seal.anim = 'slide';
    }
    refreshMovers(state);
    return state;
  }

  const { track } = state.config;
  const seals = state.seals;
  const n = seals.length;

  // 0. Fish taken FISH_RESPAWN_TICKS ago come back (snowball pickups after PICKUP_RESPAWN_TICKS);
  // knocked-loose drops expire; revenge marks run out.
  for (let id = 0; id < state.claimedAt.length; id++) {
    const at = state.claimedAt[id] ?? -1;
    const wait = track.items[id]?.kind === 'snowball-pickup' ? RULES.PICKUP_RESPAWN_TICKS : RULES.FISH_RESPAWN_TICKS;
    if (at >= 0 && t - at >= wait) {
      state.claimed[id] = -1;
      state.claimedAt[id] = -1;
    }
  }
  if (state.drops.length > 0) state.drops = state.drops.filter((d) => d.expires > t);
  for (const seal of seals) {
    if (seal.markTicks > 0) {
      seal.markTicks -= 1;
      if (seal.markTicks === 0) seal.mark = -1;
    }
  }

  // 0b. AFK auto-drive (only with config.humans): a seat flagged `auto` is
  // driven by the standard bot from the start-of-tick state, unless the seat
  // itself sent an input this tick (that hands control back, below). These
  // inputs are made here, never logged: a replay makes them the same way.
  const humans = state.config.humans;
  const spoke: boolean[] = seals.map(() => false);
  for (const inp of inputs) if (inp.seat >= 0 && inp.seat < n && !isServerAction(inp.action)) spoke[inp.seat] = true;
  let all: readonly InputEvent[] = inputs;
  if (humans !== undefined) {
    for (const seal of seals) {
      if (!seal.auto || seal.finishTick >= 0 || spoke[seal.seat]) continue;
      seal.autoTicks += 1;
      all = all.concat(botInputs(state, seal.seat));
    }
  }

  // 1. Inputs.
  const bumped: boolean[] = seals.map(() => false);
  for (const inp of canonicalInputs(all, n)) {
    const seal = seals[inp.seat];
    if (seal !== undefined) applyAction(state, seal, inp.action, bumped, t);
  }

  // 1b. Input silence of human seats -> AFK -> auto-driven; any own input -> back.
  if (humans !== undefined) {
    for (const h of humans) {
      const seal = seals[h];
      if (seal === undefined || seal.finishTick >= 0) continue;
      if (spoke[h]) {
        seal.idleTicks = 0;
        if (seal.afk || seal.auto) {
          seal.afk = false;
          seal.auto = false;
          state.events.push({ type: 'afk', tick: t, seat: h, state: 'back' });
        }
        continue;
      }
      seal.idleTicks += 1;
      if (seal.idleTicks === RULES.AFK_IDLE_TICKS) {
        seal.afk = true;
        state.events.push({ type: 'afk', tick: t, seat: h, state: 'idle' });
      } else if (seal.idleTicks === RULES.AFK_IDLE_TICKS + RULES.AFK_GRACE_TICKS) {
        seal.auto = true;
        state.events.push({ type: 'afk', tick: t, seat: h, state: 'auto' });
      }
    }
  }

  // 1c. Catch-up levels from the start-of-tick positions,
  // then the final sprint DAG storm.
  updateCatchup(state);
  updateStorm(state, t);
  // Storm boosts: the best start-of-tick distance of the OTHER seals, for the never-past-1st rule.
  let lead1 = -1, lead2 = -1, leadSeat = -1, lead2Seat = -1;
  if (state.stormTick >= 0) {
    for (const x of seals) {
      const m = rankS(track, x);
      if (m > lead1) { lead2 = lead1; lead2Seat = leadSeat; lead1 = m; leadSeat = x.seat; } else if (m > lead2) { lead2 = m; lead2Seat = x.seat; }
    }
  }
  const stormV = seals.map((x) => x.v); // start-of-tick speeds, for the storm boost's never-past-1st cap

  // 2. Drafting and Seal Train links from start-of-tick positions (seat order).
  const drafting: boolean[] = seals.map(() => false);
  const pulling: boolean[] = seals.map(() => false);
  for (const seal of seals) {
    if (seal.finishTick >= 0) {
      breakTrain(seal, t);
      continue;
    }
    const lane = effectiveLane(seal);
    for (const other of seals) {
      if (other === seal || other.finishTick >= 0 || other.route !== seal.route || effectiveLane(other) !== lane) continue;
      const d = other.s - seal.s;
      if (d > 0 && d <= RULES.DRAFT_RANGE) {
        drafting[seal.seat] = true;
        break;
      }
    }
    // Seal Train: keep the link while it latches, else find one.
    let leader = seal.trainWith >= 0 ? seals[seal.trainWith] : undefined;
    if (leader !== undefined) {
      const d = leader.s - seal.s;
      const dl = effectiveLane(leader) - lane;
      const holds =
        seal.trainHeld &&
        seal.stunTicks === 0 &&
        leader.finishTick < 0 &&
        leader.stunTicks === 0 &&
        leader.route === seal.route &&
        d > 0 &&
        d <= RULES.TRAIN_HOLD_RANGE &&
        dl >= -1 &&
        dl <= 1;
      if (holds && seal.trainTicks >= RULES.TRAIN_MAX_LINK) {
        // The link has run its time: it lets go by itself, as a slingshot when it can.
        slingshot(state, seal, t);
        breakTrain(seal, t);
        leader = undefined;
      } else if (!holds) {
        breakTrain(seal, t);
        leader = undefined;
      }
    }
    if (seal.trainCooldown > 0 && seal.trainWith < 0) seal.trainCooldown -= 1;
    if (leader === undefined && seal.trainHeld && seal.stunTicks === 0 && seal.airTicks === 0 && seal.trainCooldown === 0) {
      leader = trainCandidate(seals, seal, RULES.TRAIN_RANGE);
      if (leader !== undefined) {
        const again = leader.seat === seal.trainLastLeader && seal.trainLastAt >= 0 && t - seal.trainLastAt <= RULES.TRAIN_REPEAT_WINDOW;
        seal.trainRepeat = again ? Math.min(seal.trainRepeat + 1, RULES.TRAIN_REPEAT_PCT.length - 1) : 0;
        seal.trainWith = leader.seat;
        seal.trainTicks = 0;
        seal.trainDelay = 0;
        state.events.push({ type: 'train-link', tick: t, seat: seal.seat, leader: leader.seat });
      }
    }
    if (leader === undefined) continue;
    seal.trainTicks += 1;
    if (seal.trainTicks % RULES.TRAIN_PART_TICKS === 0 && seal.trainRepeat < 2) addCharge(seal, 1);
    // Train streak per pair: every STREAK_TICKS linked together over the race, both earn a little.
    const lo = seal.seat < leader.seat ? seal.seat : leader.seat;
    const hi = seal.seat < leader.seat ? leader.seat : seal.seat;
    const pair = lo * n + hi;
    const streak = (state.trainStreak[pair] ?? 0) + 1;
    state.trainStreak[pair] = streak;
    if (streak % RULES.STREAK_TICKS === 0) {
      for (const [a, b] of [[seal, leader], [leader, seal]] as const) {
        if (a.streakRewards >= RULES.STREAK_CAP) continue;
        a.streakRewards += 1;
        addCharge(a, RULES.STREAK_PARTS);
        state.events.push({ type: 'train-streak', tick: t, seat: a.seat, partner: b.seat, seconds: Math.trunc(streak / TICK_HZ) });
      }
    }
    pulling[leader.seat] = true;
    // Tuck in: follow the leader's lane after a short delay, with a normal lane change.
    if (seal.lane !== leader.lane && seal.laneT === FP) {
      if (seal.trainDelay === 0) {
        seal.trainDelay = RULES.TRAIN_FOLLOW_DELAY;
      } else {
        seal.trainDelay -= 1;
        if (seal.trainDelay === 0 && canSteer(seal) && seal.diveArm < 0 && seal.slickTicks === 0 && seal.queuedDir === 0) {
          const dir = leader.lane < seal.lane ? -1 : 1;
          const range = laneRangeAt(track, seal.route, seal.s);
          if (seal.lane + dir >= range.lo && seal.lane + dir <= range.hi) startLaneChange(state, seal, dir, bumped, t);
        }
      }
    } else {
      seal.trainDelay = 0;
    }
  }

  // 3. Physics.
  const prevS: number[] = seals.map((x) => x.s);
  const prevRoute: number[] = seals.map((x) => x.route);
  const finishers: SealState[] = [];
  const fishClaims: FishClaim[] = [];
  for (const seal of seals) {
    if (seal.finishTick >= 0) {
      // Past the line: glide to a stop inside the runout.
      seal.v = pct(seal.v, RULES.FINISH_GLIDE_PCT);
      seal.vFrac = 0;
      seal.s = Math.min(seal.s + seal.v, track.length + track.runout);
      continue;
    }
    const wasAir = seal.airTicks > 0;
    const wasHop = wasAir && seal.hopAir;
    const branch = branchOf(track, seal.route);
    let accel = branch !== undefined ? branch.slope : (sectionAt(track, seal.s)?.slope ?? 0);
    let cap: number = RULES.MAX_V;
    let dragDiv: number = RULES.DRAG_DIV;

    if (seal.stunTicks > 0) {
      seal.stunTicks -= 1; // spinning: no push, no boost
    } else {
      accel += RULES.PUSH;
      if (seal.boostTicksLeft > 0) {
        // a storm boost pushes only while some other seal is still ahead (it never takes 1st)
        const others = seal.seat === leadSeat ? lead2 : lead1;
        if (!seal.stormBoost || rankS(track, seal) < others) {
          accel += RULES.BOOST_ACCEL;
          cap = RULES.BOOST_MAX_V;
        } else {
          // level with or ahead of everyone on a storm boost: no push, and no faster than the seal it
          // caught (its extra speed bleeds off), so the storm's charge never carries anyone into 1st
          const firstV = stormV[seal.seat === leadSeat ? lead2Seat : leadSeat] ?? cap;
          if (firstV < cap) cap = firstV;
        }
        seal.boostTicksLeft -= 1;
        if (seal.boostTicksLeft === 0) {
          seal.boostTicksTotal = 0;
          seal.stormBoost = false;
        }
      }
    }
    if (seal.slickTicks > 0) {
      dragDiv *= 2;
      cap += RULES.SLICK_MAX_BONUS;
      seal.slickTicks -= 1;
    }
    if (drafting[seal.seat] === true) {
      accel += RULES.DRAFT_ACCEL;
      cap += RULES.DRAFT_MAX_BONUS;
    }
    if (seal.dashTicks > 0) {
      // dash panel / landed trick burst, paused while spinning
      if (seal.stunTicks === 0) {
        accel += RULES.DASH_ACCEL;
        cap += RULES.DASH_CAP_BONUS;
      }
      seal.dashTicks -= 1;
    }
    if (seal.coinTicks > 0) {
      // Kaspa coin glide: a tiny push and cap bonus, paused while spinning
      if (seal.stunTicks === 0) {
        accel += RULES.COIN_ACCEL;
        cap += RULES.COIN_CAP_BONUS;
      }
      seal.coinTicks -= 1;
    }
    if (seal.slingCooldown > 0) seal.slingCooldown -= 1;
    if (seal.slingTicks > 0) {
      if (seal.stunTicks > 0) {
        seal.slingTicks = 0;
      } else {
        accel += RULES.SLING_ACCEL;
        if (cap < RULES.SLING_MAX_V) cap = RULES.SLING_MAX_V;
        seal.slingTicks -= 1;
      }
    }
    const trainLeader = seal.trainWith >= 0 ? seals[seal.trainWith] : undefined;
    if (trainLeader !== undefined && seal.stunTicks === 0) {
      const ramp = seal.trainTicks >= RULES.TRAIN_RAMP_TICKS ? RULES.TRAIN_RAMP_TICKS : seal.trainTicks;
      // A repeat link behind the same leader gives a reduced bonus (TRAIN_REPEAT_PCT).
      const pctBonus = RULES.TRAIN_REPEAT_PCT[seal.trainRepeat] ?? 100;
      accel += Math.trunc((RULES.TRAIN_ACCEL * pctBonus) / 100);
      let bonus = RULES.TRAIN_BONUS_MIN + Math.trunc(((RULES.TRAIN_BONUS_MAX - RULES.TRAIN_BONUS_MIN) * ramp) / RULES.TRAIN_RAMP_TICKS);
      if (trainLeader.trainWith >= 0) bonus += RULES.TRAIN_CHAIN_BONUS;
      cap += Math.trunc((bonus * pctBonus) / 100);
      // Hold station about TRAIN_GAP behind: no closing faster than the leader inside it
      // (unless boosting, which is the way past).
      if (trainLeader.s - seal.s < RULES.TRAIN_GAP && seal.boostTicksLeft === 0 && seal.slingTicks === 0 && cap > trainLeader.v) {
        cap = trainLeader.v;
      }
    }
    if (pulling[seal.seat] === true && seal.stunTicks === 0) {
      accel += RULES.TRAIN_LEADER_ACCEL;
      cap += RULES.TRAIN_LEADER_BONUS;
    }
    accel -= floorDiv(seal.v * seal.v, dragDiv);
    if (seal.v >= cap && accel > 0) accel = 0; // no gain past the cap

    seal.vFrac += accel;
    const dv = floorDiv(seal.vFrac, ACCEL_SCALE);
    seal.vFrac -= dv * ACCEL_SCALE;
    seal.v += dv;
    if (seal.v > cap) seal.v = cap + Math.trunc(((seal.v - cap) * (RULES.OVER_CAP_DIV - 1)) / RULES.OVER_CAP_DIV);
    if (seal.v < 0) {
      seal.v = 0;
      seal.vFrac = 0;
    }
    if (seal.airTicks > 0) {
      seal.airTicks -= 1;
      if (seal.trickTicks > 0) seal.trickTicks -= 1;
      // never down on an obstacle: if one would be under it, the air runs on to land past it
      if (seal.airTicks === 0) extendLanding(state, seal, t);
      // landing: tricks done in time pay their burst (more for a combo); still spinning a combo trick: a wipeout
      if (seal.airTicks === 0) {
        if (seal.trickTicks > 0 && seal.combo >= 2) {
          seal.stunTicks = RULES.WIPEOUT_STUN_TICKS;
          seal.v = pct(seal.v, RULES.WIPEOUT_SLOW_PCT);
          seal.vFrac = 0;
          endBoost(seal);
                seal.queuedDir = 0;
          state.events.push({ type: 'wipeout', tick: t, seat: seal.seat });
          state.events.push({ type: 'hit', tick: t, seat: seal.seat, item: -1 });
        } else {
          // a landed trick (or combo) and a stuck landing both pay; together they add up
          const tricks = seal.trick === 1 ? RULES.TRICK_TICKS + (seal.combo - 1) * RULES.COMBO_TICKS : 0;
          const burst = tricks + (seal.land === 1 ? RULES.STICK_TICKS : 0);
          if (burst > 0) seal.dashTicks = Math.max(seal.dashTicks, burst);
          if (seal.trick === 1) state.events.push({ type: 'trickLand', tick: t, seat: seal.seat });
        }
        seal.trick = 0;
        seal.airDir = 0;
        seal.land = 0;
        seal.combo = 0;
        seal.trickTicks = 0;
        seal.hopAir = false;
      }
    }
    if (seal.hopCooldown > 0) seal.hopCooldown -= 1;
    if (seal.bumpTicks > 0) seal.bumpTicks -= 1;
    if (seal.steerDelay > 0) seal.steerDelay -= 1;

    // Lane progress (slower on mirror ice), then a queued change once settled (it may bump too).
    if (seal.laneT < FP) {
      seal.laneT = Math.min(FP, seal.laneT + (seal.slickTicks > 0 ? RULES.SLICK_LANE_STEP : RULES.LANE_STEP));
      if (seal.laneT === FP) seal.laneFrom = seal.lane;
    }
    if (seal.laneT === FP && seal.queuedDir !== 0 && seal.steerDelay === 0) {
      const dir = seal.queuedDir;
      seal.queuedDir = 0;
      const next = seal.lane + dir;
      const range = laneRangeAt(track, seal.route, seal.s);
      if (canSteer(seal) && seal.diveArm < 0 && next >= range.lo && next <= range.hi) startLaneChange(state, seal, dir, bumped, t);
    }

    prevS[seal.seat] = seal.s;
    prevRoute[seal.seat] = seal.route;
    moveAlongRoutes(state, seal, wasAir, t, fishClaims, wasHop);

    // Split checkpoints crossed this tick (by main-track distance, so a dive or the shortcut counts too).
    const cps = checkpointsOf(track);
    const mainNow = sealMainS(track, seal);
    while (seal.checkpoint < cps.length && mainNow >= (cps[seal.checkpoint] ?? 0)) {
      seal.splits[seal.checkpoint] = t;
      state.events.push({ type: 'split', tick: t, seat: seal.seat, checkpoint: seal.checkpoint });
      seal.checkpoint += 1;
    }

    if (seal.route === 0 && seal.s >= track.length) {
      seal.finishTick = t;
      // past the line nobody is AFK any more (autoTicks keeps the "auto" record)
      seal.afk = false;
      seal.auto = false;
      endBoost(seal);
        seal.stunTicks = 0;
      seal.queuedDir = 0;
      seal.steerDelay = 0;
      breakTrain(seal, t);
      seal.slingTicks = 0;
      finishers.push(seal);
    }
  }

  settleFish(state, fishClaims, t);
  settleDrops(state, prevS, prevRoute, t);
  thanksForTheRide(state, t);
  flySnowballs(state, t);

  // 4. Places for this tick's finishers: earlier crossing = larger (s - L) / v.
  const L = track.length;
  finishers.sort((a, b) => {
    const lhs = (b.s - L) * a.v;
    const rhs = (a.s - L) * b.v;
    if (lhs !== rhs) return lhs - rhs;
    return a.seat - b.seat;
  });
  for (const seal of finishers) {
    state.order.push(seal.seat);
    state.events.push({ type: 'finish', tick: t, seat: seal.seat, place: state.order.length });
    if (humans !== undefined && state.firstHumanFinish < 0 && humans.includes(seal.seat)) state.firstHumanFinish = t;
  }

  // 5. Advance; end of race: everyone in, or the finish window after the first
  // human finisher (config.humans only), or the hard cap. The rest are DNF,
  // ranked by main-track distance, then seat.
  state.tick = t + 1;
  const allDone = state.order.length >= n;
  const windowOver = state.firstHumanFinish >= 0 && state.tick - state.firstHumanFinish >= RULES.FINISH_WINDOW_TICKS;
  if (allDone || windowOver || state.tick - COUNTDOWN_TICKS >= RULES.HARD_CAP_TICKS) {
    const mainS = (x: SealState): number => sealMainS(track, x);
    const rest = seals
      .filter((x) => x.finishTick < 0)
      .sort((a, b) => (mainS(b) !== mainS(a) ? mainS(b) - mainS(a) : a.seat - b.seat));
    for (const seal of rest) {
      seal.dnf = true;
      seal.afk = false;
      seal.auto = false;
      state.order.push(seal.seat);
    }
    state.phase = 'finished';
  }

  // 6. Anim, Seal Train state for the HUD (and the deprecated boostTicks mirror).
  for (const seal of seals) {
    seal.boostTicks = seal.boostTicksLeft;
    seal.trainMaxLeft = seal.trainWith >= 0 ? RULES.TRAIN_MAX_LINK - seal.trainTicks : 0;
    if (seal.finishTick >= 0) seal.trainState = 'none';
    else if (seal.slingTicks > 0) seal.trainState = 'slingshot';
    else if (seal.trainWith >= 0) seal.trainState = seal.lane === seals[seal.trainWith]?.lane && seal.laneT === FP ? 'linked' : 'linking';
    else if (seal.trainCooldown > 0) seal.trainState = 'cooling';
    else if (!seal.trainHeld && seal.stunTicks === 0 && trainCandidate(seals, seal, RULES.TRAIN_RANGE) !== undefined) seal.trainState = 'ready';
    else seal.trainState = 'none';
    if (seal.finishTick >= 0) seal.anim = 'victory';
    else if (seal.stunTicks > 0) seal.anim = 'spin';
    else if (seal.bumpTicks > 0) seal.anim = 'bump';
    else if (routeKindOf(track, seal.route) === 'dive') seal.anim = 'dive';
    else if (seal.boostTicksLeft > 0 || seal.slingTicks > 0) seal.anim = 'boost'; // a slingshot shows as a short boost
    else seal.anim = 'slide';
  }
  refreshMovers(state);
  return state;
}
