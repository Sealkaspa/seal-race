/**
 * Deterministic bots. A bot's choice is a pure function of the race state and
 * an integer hash of (seed, seat, tick), so a replay of the logged inputs and a
 * fresh run of the bots agree, and two races with different seeds differ.
 *
 * Skill per seat (45..90) sets how often a bot looks at the track, how far
 * ahead it sees, how keen it is on fish and how freely it spends boost charges.
 * The best bot still reacts late now and then and spends charges at random times,
 * so a racer who dodges everything and boosts with purpose beats the field.
 *
 * `expertInputs` is the same logic at full attention with no misses: used to
 * tune the track (a clean run), for the renderer's autopilot and in tests; it
 * is not used for seat bots.
 *
 * Routes (Ice Canyon): a driver reads only the items of the route it is on
 * and keeps to that route's lanes. Before a dive hole it may line up in the
 * hole's lane and press 'dive' inside the window; before the waterfall split
 * it either lines up in the shortcut's lanes or keeps out of them. Bots
 * decide per race (skill-weighted for the dive); the expert always dives and
 * takes the shortcut unless told not to (ExpertOptions).
 */
import { hashInts } from './hash.ts';
import { RULES } from './rules.ts';
import { catchupVisible, effectiveLane, isObstacle, laneRangeAt, moverLaneX, routeItems, routePickups, trainCandidate } from './sim.ts';
import { COUNTDOWN_TICKS, FP, type Action, type InputEvent, type RaceState, type SealState, type TrackItem } from './types.ts';

/**
 * Bots are TEST ONLY : they fill empty seats in the offline
 * build so a race can be played and tuned. Real races are people. The
 * renderer shows BOT_LABEL next to every seat a bot drives.
 */
export const BOTS_ARE_TEST_ONLY = true;
export const BOT_LABEL = 'TEST BOT';

const SALT_SKILL = 0x5c11;
const SALT_TICK = 0xb071;
const SALT_DIVE = 0xd17e;
const SALT_FALL = 0xfa11;
const SALT_CRACK = 0xc4ac;
const SALT_STYLE = 0x5717;

export const BOT_SKILL_MIN = 45;
export const BOT_SKILL_MAX = 90;

/** Skill of the bot in `seat` for this seed: BOT_SKILL_MIN..BOT_SKILL_MAX. */
export function botSkill(seed: number, seat: number): number {
  return BOT_SKILL_MIN + (hashInts(seed, seat, SALT_SKILL) % (BOT_SKILL_MAX - BOT_SKILL_MIN + 1));
}

/**
 * How far past mirror ice a seal cannot get out of its lane any more: the
 * slide-out delay plus half a slow lane change (~22 ticks at ~400 mm/tick).
 */
const SLICK_REACH = 9000;

/** What a driver knows when it reads the track: where it is, how fast, how careful. */
interface View {
  readonly items: readonly TrackItem[];
  readonly tick: number;
  /** Speed used to predict arrival times, mm/tick (> 0). */
  readonly v: number;
  /** Extra lateral margin (lane units) kept from a rolling item. */
  readonly rollMargin: number;
  /** Lanes usable on the driver's route. */
  readonly lo: number;
  readonly hi: number;
}

/** True when `item` is an obstacle in `lane` when a seal at `from` gets there. */
function hazardFor(view: View, item: TrackItem, lane: number, from: number): boolean {
  if (!isObstacle(item)) return false;
  if (item.roll === undefined) return item.lanes.includes(lane);
  const eta = Math.trunc((item.s - from) / view.v);
  const x = moverLaneX(item, view.tick + (eta > 0 ? eta : 0));
  return Math.abs(lane * FP - x) < RULES.MOVER_HIT_HALF + view.rollMargin;
}

/** True when an obstacle in `lane` lies within (from, to]. */
function blockedIn(view: View, lane: number, from: number, to: number, origin: number): boolean {
  for (const item of view.items) {
    if (item.s > to) break; // items are in s order
    if (item.s > from && hazardFor(view, item, lane, origin)) return true;
  }
  return false;
}

/**
 * Distance to the first danger in `lane` within (from, to], or -1. Mirror ice
 * counts as danger when an obstacle sits in the same lane close behind it
 * (steering on the ice is delayed, so there is no getting out in time).
 */
function obstacleIn(view: View, lane: number, from: number, to: number): number {
  for (const item of view.items) {
    if (item.s <= from) continue;
    if (item.s > to) break;
    if (hazardFor(view, item, lane, from)) return item.s - from;
    if (item.kind === 'mirror-ice' && item.lanes.includes(lane) && blockedIn(view, lane, item.s, item.s + SLICK_REACH, from)) {
      return item.s - from;
    }
  }
  return -1;
}

/** A fish to steer for: where it is and its lane. */
interface FishTarget {
  readonly s: number;
  readonly lane: number;
}

/**
 * Nearest unclaimed fish in lanes lane-reach..lane+reach within (from, to]:
 * a track fish, or a catch-up fish there for this seal (none for the front
 * half of the field). Coins are not chased.
 */
function fishNear(state: RaceState, view: View, seal: SealState, lane: number, from: number, to: number, reach: number, pickups = false, boosts = false): FishTarget | undefined {
  const ok = (l: number): boolean => l >= lane - reach && l <= lane + reach && l >= view.lo && l <= view.hi;
  let best: FishTarget | undefined;
  for (const item of view.items) {
    if (item.s <= from) continue;
    if (item.s > to) break;
    // dash panels and ramps are worth lining up for too: a keen (skilled) driver takes them
    if (item.kind !== 'fish' && item.kind !== 'teal-fish' && !(boosts && (item.kind === 'dash' || item.kind === 'ramp' || item.kind === 'mega-ramp')) && !(pickups && item.kind === 'snowball-pickup')) continue;
    if (state.claimed[item.id] !== -1) continue;
    const l = item.lanes[0] ?? -9;
    if (ok(l)) {
      best = { s: item.s, lane: l };
      break;
    }
  }
  if (seal.catchup > 0) {
    for (const p of routePickups(state.config.track, 'catchup', seal.route)) {
      if (p.s <= from) continue;
      if (p.s > to || (best !== undefined && p.s >= best.s)) break;
      if (ok(p.lane) && catchupVisible(state, seal.seat, p)) return { s: p.s, lane: p.lane };
    }
  }
  return best;
}

const CLEAR = Number.MAX_SAFE_INTEGER;

/** Bot boost press rate: skill / BOT_BOOST_DIV per mille per tick (skill / 5 with 1.2 s stamina boosts; 15 with 16 seats; 12 since 10 seats). */
const BOT_BOOST_DIV = 12;

/**
 * A clean driver does not change lanes for a fish into traffic: a seal in the
 * target lane within this distance, or one beside the target lane that could
 * shove it straight back, means wait. (Lane changes in a pack start bump
 * wars, and each bump costs a quarter of the speed.)
 */
const PACK_RANGE = 4000;

function traffic(state: RaceState, seal: SealState, lane: number, range: number): boolean {
  for (const other of state.seals) {
    if (other === seal || other.finishTick >= 0 || other.route !== seal.route) continue;
    if (Math.abs(other.s - seal.s) >= range) continue;
    const ol = effectiveLane(other);
    if (ol >= lane - 1 && ol <= lane + 1 && ol !== effectiveLane(seal)) return true;
  }
  return false;
}

/**
 * Pick a lane step away from danger. Every lane is scored by how long it
 * stays clear; the driver heads for the best one, nearest first. A step into
 * a neighbour is taken when that neighbour stays clear longer than the own
 * lane, or (on the way to a lane two or more over) long enough to pass
 * through it. This is what gets a seal out of the wall-side lane of a log.
 */
function dodge(view: View, lane: number, s: number, look: number, own: number, preferLeft: boolean): number {
  const clear: number[] = [];
  for (let l = 0; l <= view.hi; l++) {
    const d = l < view.lo ? -1 : obstacleIn(view, l, s, s + look + 6000);
    clear.push(l < view.lo ? -1 : d < 0 ? CLEAR : d);
  }
  let best = -1;
  for (let k = 1; k <= view.hi - view.lo; k++) {
    for (const sign of preferLeft ? [-1, 1] : [1, -1]) {
      const l = lane + sign * k;
      if (l < view.lo || l > view.hi) continue;
      const c = clear[l] ?? -1;
      if (c <= own) continue;
      if (best < 0 || c > (clear[best] ?? -1)) best = l;
    }
  }
  if (best < 0) return 0;
  const dir = best < lane ? -1 : 1;
  const next = clear[lane + dir] ?? -1;
  if (next > own) return dir;
  // Passing through the neighbour: we count as in it from ~6 to ~18 ticks of a two-step change.
  if (best !== lane + dir && next > view.v * 20) return dir;
  return 0;
}

/** How far ahead (mm) a driver starts lining up for a dive hole or the waterfall split. */
const PLAN_RANGE = 60000;

/** Route choices for one race: dive at a hole when one is reachable, take the waterfall shortcut. */
interface RoutePlan {
  readonly dive: boolean;
  readonly shortcut: boolean;
  /** Go for a cracked-wall passage (line up in its lane with a boost in hand, boost into it). */
  readonly crack: boolean;
}

/**
 * The lane the driver wants to be in for its route plan, the dive hole it is
 * lining up for (or undefined), or -1 when no plan applies here.
 */
function planLane(state: RaceState, seal: SealState, plan: RoutePlan, v: number): { lane: number; hole: number; ahead: number; crack?: boolean } {
  const none = { lane: -1, hole: -1, ahead: 0 };
  if (seal.route !== 0) return none;
  const lane = effectiveLane(seal);
  for (const b of state.config.track.branches ?? []) {
    const ahead = b.fromS - seal.s;
    if (ahead <= 0 || ahead > PLAN_RANGE) continue;
    if (b.kind === 'dive') {
      if (!plan.dive) continue;
      const hl = b.lanes[0] ?? 0;
      // Reachable: each lane step takes ~12 ticks; keep a margin to settle before the window ends.
      const steps = hl > lane ? hl - lane : lane - hl;
      if (ahead < steps * v * 14 + v * 4) continue;
      return { lane: hl, hole: b.id, ahead };
    }
    if (b.kind === 'crack') {
      // only with a boost in hand (or running): without one the wall just stays shut
      if (!plan.crack || (seal.charges === 0 && seal.boostTicksLeft === 0)) continue;
      const cl = b.lanes[0] ?? 0;
      const steps = cl > lane ? cl - lane : lane - cl;
      if (ahead < steps * v * 14 + v * 4) continue;
      return { lane: cl, hole: -1, ahead, crack: true };
    }
    const lo = b.lanes[0] ?? 0;
    const hi = b.lanes[b.lanes.length - 1] ?? lo;
    if (plan.shortcut) return { lane: lane < lo ? lo : lane > hi ? hi : lane, hole: -1, ahead };
    // Keep out: the nearest lane outside the shortcut's lanes.
    if (lane < lo || lane > hi) return { lane, hole: -1, ahead };
    return { lane: lo > 0 ? lo - 1 : hi + 1, hole: -1, ahead };
  }
  return none;
}

function decide(state: RaceState, seal: SealState, skill: number, perfect: boolean, plan: RoutePlan, boostDiv: number = BOT_BOOST_DIV): Action[] {
  const track = state.config.track;
  const items = routeItems(track, seal.route);
  const range = laneRangeAt(track, seal.route, seal.s);
  const seed = state.config.seed;
  const r = hashInts(seed, seal.seat, state.tick, SALT_TICK);
  const out: Action[] = [];
  const steerable =
    seal.laneT >= FP && seal.stunTicks === 0 && seal.airTicks === 0 && seal.steerDelay === 0 && seal.queuedDir === 0;
  const v = seal.v > 120 ? seal.v : 120;
  const view: View = { items, tick: state.tick, v, rollMargin: perfect ? 250 : 450, lo: range.lo, hi: range.hi };
  // a trick off a ramp: the expert always lands one; a bot tries a few ticks into the air with a
  // skill-scaled chance, and a weaker one sometimes presses too late (no burst)
  // stick the landing: the expert always on the 3rd-last tick of air; a bot on a skill-scaled chance at
  // a tick inside the window
  if (seal.airTicks > 0 && !seal.hopAir && seal.land === 0 && seal.stunTicks === 0) {
    if (perfect) { if (seal.airTicks === 3) return ['dive']; }
    else if (seal.airTicks === 2 + ((r >>> 6) % (RULES.LAND_WINDOW_TICKS - 2)) && ((r >>> 14) % 100) < skill) return ['dive'];
  }
  // a trick (the arrow keys): the expert always early; a bot a few ticks in with a skill-scaled chance,
  // or (a weaker one) sometimes too late (no burst). The style (which arrow) is looks only.
  if (seal.airTicks > 0 && !seal.hopAir && seal.trick === 0 && seal.stunTicks === 0) {
    const style: Action[] = ['left', 'right', 'dive', 'boost'];
    const key = style[hashInts(state.config.seed, seal.seat, state.tick - seal.airTicks, SALT_STYLE) % 4]!;
    const late = RULES.TRICK_LATE_TICKS;
    const flown = seal.airMax - seal.airTicks;
    if (perfect) { if (flown === 6) return [key]; }
    else if (flown === 8 && ((r >>> 10) % 100) < skill) return [key];
    else if (seal.airTicks === late - 1 && ((r >>> 10) % 100) < Math.trunc((100 - skill) / 3)) return [key === 'dive' ? 'left' : key];
  }
  // a combo off a mega ramp: the next trick as soon as the last one ends, if it can finish before the
  // landing; a bot goes for it on a skill-scaled chance, and a weaker one sometimes too late (a wipeout)
  if (seal.airTicks > 0 && !seal.hopAir && seal.trick === 1 && seal.trickTicks === 0 && seal.airMax >= RULES.MEGA_AIR_TICKS && seal.combo < RULES.COMBO_MAX && seal.stunTicks === 0) {
    const style: Action[] = ['left', 'right', 'boost', 'dive'];
    const key = style[hashInts(state.config.seed, seal.seat, state.tick, SALT_STYLE) % 4]!;
    const fits = seal.airTicks >= RULES.TRICK_SPIN_TICKS + 1;
    if (perfect) { if (fits) return [key]; }
    else if (fits && seal.airTicks >= RULES.TRICK_SPIN_TICKS + 3 && ((r >>> 10) % 100) < skill - 20) return [key];
    else if (!fits && seal.airTicks >= RULES.TRICK_SPIN_TICKS - 6 && ((r >>> 10) % 100) < Math.trunc((100 - skill) / 8)) return [key];
  }
  const lane = effectiveLane(seal);
  const lookTicks = perfect ? 34 : 10 + Math.trunc((skill * 20) / 100);
  const look = v * lookTicks;
  const own = obstacleIn(view, lane, seal.s, seal.s + look);

  // Attention: perfect looks every tick; a bot only on some ticks.
  const think = perfect || r % 1000 < 250 + skill * 6;
  const want = planLane(state, seal, plan, v);
  if (think && want.hole >= 0 && seal.diveArm < 0 && lane === want.lane && seal.laneT >= FP && want.ahead <= RULES.DIVE_WINDOW) {
    out.push('dive');
  }
  if (steerable && think) {
    if (own >= 0) {
      const dir = dodge(view, lane, seal.s, look, own, ((r >>> 10) & 1) === 0);
      if (dir !== 0) out.push(dir < 0 ? 'left' : 'right');
      else if (hopOver(seal, own, v, perfect, skill, r) && !pillarAt(view, lane, seal.s + own)) out.push('hop'); // boxed in: hop it (Space is Hop)
    } else if (want.lane >= 0) {
      // Lining up for a dive hole or the waterfall split (or keeping out of it).
      if (want.lane !== lane) {
        const dir = want.lane < lane ? -1 : 1;
        if (obstacleIn(view, lane + dir, seal.s, seal.s + look + 6000) < 0) out.push(dir < 0 ? 'left' : 'right');
      }
    } else if (seal.slickTicks === 0) {
      const keen = perfect || ((r >>> 12) % 100) < skill;
      if (keen) {
        // A clean driver reads fish two lanes over and further ahead (lines up early).
        // Snowball pickups count as fish while the hands are empty.
        const fish = fishNear(state, view, seal, lane, seal.s + v * 8, seal.s + (perfect ? 36000 : 20000), perfect ? 2 : 1, seal.snowball === 0, !perfect);
        const fl = fish?.lane;
        if (fish !== undefined && fl !== undefined && fl !== lane) {
          const dir = fl < lane ? -1 : 1;
          const until = Math.max(fish.s + 3000, seal.s + look + 6000);
          const crowded = perfect && traffic(state, seal, lane + dir, PACK_RANGE);
          if (!crowded && obstacleIn(view, lane + dir, seal.s, until) < 0) out.push(dir < 0 ? 'left' : 'right');
        }
      }
      // A clean driver bumps first: a rival alongside will sooner or later
      // shove it, so it shoves the rival (the mover wins) when that lane is clear.
      if (perfect && out.length === 0) {
        const dir = rivalAlongside(state, seal, lane, view, seal.mark);
        if (dir !== 0 && obstacleIn(view, lane + dir, seal.s, seal.s + look + 6000) < 0) out.push(dir < 0 ? 'left' : 'right');
      }
    }
  }

  // Boost (a charge, 5 s): perfect spends one as soon as the last boost ends
  // and its lane is clear ahead (boosting early breaks clear of the pack,
  // where the bumps are, and reaches the fish first; keeping a charge in
  // reserve tested worse). A bot presses at a skill-scaled random rate
  // (skill / BOT_BOOST_DIV per mille per tick, about one press every 8-16 s
  // of waiting), so it sits on charges, wastes fish at the cap and gets
  // boosts cut short by hits.
  let boosting = seal.boostTicksLeft > 0;
  // a cracked wall ahead in this lane: boost into it (the boost has to be running when the seal reaches it)
  if (want.crack && lane === want.lane && !boosting && seal.charges > 0 && seal.stunTicks === 0 && want.ahead <= v * 40) {
    out.push('boost');
    boosting = true;
  }
  if (seal.charges > 0 && !boosting && seal.stunTicks === 0) {
    if (perfect ? own < 0 : ((r >>> 4) % 1000) < Math.trunc(skill / boostDiv)) {
      out.push('boost');
      boosting = true;
    }
  }

  // Bots settle scores: a bot with its revenge mark alongside bumps it on some looks.
  if (!perfect && steerable && think && out.length === 0 && seal.mark >= 0 && ((r >>> 18) % 100) < skill) {
    const m = state.seals[seal.mark];
    if (m !== undefined && m.route === seal.route && m.finishTick < 0 && m.bumpTicks === 0 && m.airTicks === 0 && m.laneT >= FP) {
      const d = m.s - seal.s;
      const dir = m.lane - lane;
      if (d > -RULES.BUMP_RANGE && d < RULES.BUMP_RANGE && (dir === -1 || dir === 1) && lane + dir >= view.lo && lane + dir <= view.hi && obstacleIn(view, lane + dir, seal.s, seal.s + look + 6000) < 0) {
        out.push(dir < 0 ? 'left' : 'right');
      }
    }
  }

  // Bots go for a knock: a rival level or just ahead in the next lane, slower,
  // with a charge to lose, gets bumped on some looks.
  if (!perfect && steerable && think && out.length === 0 && ((r >>> 24) % 100) < Math.trunc(skill / 2)) {
    for (const other of state.seals) {
      if (other === seal || other.finishTick >= 0 || other.route !== seal.route || other.bumpTicks > 0 || other.airTicks > 0 || other.stunTicks > 0) continue;
      const d = other.s - seal.s;
      const dir = other.lane - lane;
      if (d < 0 || d >= RULES.BUMP_RANGE || (dir !== -1 && dir !== 1) || other.laneT < FP || lane + dir < view.lo || lane + dir > view.hi) continue;
      if (seal.v < other.v + RULES.KNOCK_SPEED_EDGE || other.charges * RULES.CHARGE_PARTS + other.chargeProgress < RULES.KNOCK_PARTS) continue;
      if (obstacleIn(view, lane + dir, seal.s, seal.s + look + 6000) >= 0) continue;
      out.push(dir < 0 ? 'left' : 'right');
      break;
    }
  }

  // Snowball: throw when a rival is ahead in this lane within reach (a clean
  // driver always, a bot on some looks).
  if (seal.snowball > 0 && seal.stunTicks === 0 && (perfect || (think && ((r >>> 22) % 100) < skill))) {
    const x = seal.laneT >= FP ? lane * FP : seal.lane * FP;
    for (const other of state.seals) {
      if (other === seal || other.finishTick >= 0 || other.route !== seal.route || other.airTicks > 0) continue;
      const d = other.s - seal.s;
      if (d < THROW_MIN || d > THROW_MAX) continue;
      const ox = other.laneFrom * FP + (other.lane - other.laneFrom) * other.laneT;
      if (Math.abs(ox - x) < RULES.MOVER_HIT_HALF - 100) {
        out.push('throw');
        break;
      }
    }
  }

  // Seal Train (Shift). Boosting comes first: a boost breaks away anyway, so
  // the key is let go. Otherwise hold it when a seal is in link range ahead
  // (a clean driver always, a bot on some looks), and let go for the
  // slingshot once the link is long enough and a lane beside the leader is
  // clear to pass in (a clean driver at 2.5 s, a bot at a random 2-4 s).
  const ahead = trainCandidate(state.seals, seal, RULES.TRAIN_RANGE);
  if (seal.trainHeld) {
    const linked = seal.trainWith >= 0;
    const slingAt = perfect ? RULES.TRAIN_SLING_MIN + 30 : RULES.TRAIN_SLING_MIN + ((r >>> 14) % 120);
    const passLane = linked && seal.slingCooldown === 0 && seal.trainTicks >= slingAt && passClear(view, lane, seal.s, look);
    if (boosting || passLane || (!linked && ahead === undefined)) out.push('train-off');
  } else if (!boosting && ahead !== undefined && seal.stunTicks === 0 && own < 0) {
    if (perfect || (think && ((r >>> 20) % 100) < skill)) out.push('train-on');
  }
  return out;
}


/**
 * Hop over the obstacle `d` mm ahead (no lane out): off cooldown, on the ground, and timed so the hop's air
 * (RULES.HOP_TICKS) covers it. The expert takes off HOP_LEAD ticks before it. A bot tries on a skill-scaled share of
 * its looks and picks its take-off point with a spread that grows as skill falls, so a weaker one often goes too early
 * (lands short of it) and the best bots almost never miss: hopping is a skill, like dodging.
 */
const HOP_LEAD = 14;
function hopOver(seal: SealState, d: number, v: number, perfect: boolean, skill: number, r: number): boolean {
  if (seal.hopCooldown > 0 || seal.airTicks > 0 || seal.stunTicks > 0 || d <= 0) return false;
  if (perfect) return d <= v * HOP_LEAD && d > v;
  if (((r >>> 20) % 100) >= skill) return false;
  const lead = 6 + ((r >>> 8) % (12 + Math.trunc((100 - skill) * 2 / 3)));
  return d <= v * lead && d > v * (lead - 2);
}

/** A pillar (too tall to hop: a hop into one hits it) in `lane` at exactly `s`. */
function pillarAt(view: View, lane: number, s: number): boolean {
  for (const item of view.items) {
    if (item.s > s) break;
    if (item.s === s && item.kind === 'pillar' && item.lanes.includes(lane)) return true;
  }
  return false;
}

/** Throw range for drivers: a rival ahead by this much (mm) is in the snowball's reach. */
const THROW_MIN = 3000;
const THROW_MAX = 18000;

/** A lane beside `lane` is clear far enough ahead to overtake in. */
function passClear(view: View, lane: number, s: number, look: number): boolean {
  for (const dir of [-1, 1]) {
    const l = lane + dir;
    if (l < view.lo || l > view.hi) continue;
    if (obstacleIn(view, l, s, s + look + 12000) < 0) return true;
  }
  return false;
}

/**
 * -1 / 1 when a rival that can be bumped sits in the lane to the left / right
 * within bump range (the revenge mark `prefer` first, if it is there); else 0.
 */
function rivalAlongside(state: RaceState, seal: SealState, lane: number, view: View, prefer = -1): number {
  const marked = prefer >= 0 ? state.seals[prefer] : undefined;
  for (const other of marked !== undefined ? [marked, ...state.seals] : state.seals) {
    if (other === seal || other.finishTick >= 0 || other.route !== seal.route || other.airTicks > 0 || other.bumpTicks > 0) continue;
    if (other.laneT < FP) continue;
    const d = other.s - seal.s;
    if (d <= -RULES.BUMP_RANGE || d >= RULES.BUMP_RANGE) continue;
    const dir = other.lane - lane;
    if ((dir === -1 || dir === 1) && lane + dir >= view.lo && lane + dir <= view.hi) return dir;
  }
  return 0;
}

function toInputs(state: RaceState, seat: number, actions: readonly Action[]): InputEvent[] {
  return actions.map((action) => ({ tick: state.tick, seat, action }));
}

/**
 * A bot's route choices for this race: it tries to dive with probability
 * skill % (45..90 %) and takes the waterfall shortcut in about 4 races of 10.
 */
function botPlan(seed: number, seat: number, skill: number): RoutePlan {
  return {
    dive: hashInts(seed, seat, SALT_DIVE) % 100 < skill,
    shortcut: hashInts(seed, seat, SALT_FALL) % 100 < 40,
    crack: hashInts(seed, seat, SALT_CRACK) % 100 < Math.trunc(skill / 2), // a secret: the better bots, some races
  };
}

/** The actions the bot in `seat` takes at the current tick. */
export function botInputs(state: RaceState, seat: number): InputEvent[] {
  const seal = state.seals[seat];
  if (state.phase !== 'racing' || seal === undefined || seal.finishTick >= 0) return [];
  const seed = state.config.seed;
  const skill = botSkill(seed, seat);
  return toInputs(state, seat, decide(state, seal, skill, false, botPlan(seed, seat, skill)));
}

/** Route choices for the expert driver. Both default to true. */
export interface ExpertOptions {
  /** Dive at a hole (Ice Canyon). */
  readonly dive?: boolean;
  /** Take the waterfall shortcut (Ice Canyon). */
  readonly shortcut?: boolean;
  /** Boost through a cracked-wall passage. */
  readonly crack?: boolean;
}

/** A flawless driver (full attention, long look-ahead, spends every charge, dives cleanly). */
export function expertInputs(state: RaceState, seat: number, opts: ExpertOptions = {}): InputEvent[] {
  const seal = state.seals[seat];
  if (state.phase !== 'racing' || seal === undefined || seal.finishTick >= 0) return [];
  const plan: RoutePlan = { dive: opts.dive !== false, shortcut: opts.shortcut !== false, crack: opts.crack !== false };
  return toInputs(state, seat, decide(state, seal, 100, true, plan));
}

/**
 * Driver profiles for measuring race length (tools/race-length.ts) and for
 * tests: 'skilled' is expertInputs (clean lines, dives, takes the shortcut,
 * spends every charge); 'average' and 'slow' are the seat-bot logic at a
 * fixed skill (PROFILE_SKILL), with that skill's route choices for the seat.
 */
export type DriverProfile = 'skilled' | 'average' | 'slow';

/**
 * The 'average' and 'slow' profiles: a bot skill (seat bots draw 45..90) and
 * a boost press divisor (presses at skill / boostDiv per mille per tick; seat
 * bots use 12). The average player (skill 45) looks ahead less, chases fish
 * less and presses boost about once every 16 s of waiting, so it ends up with
 * about 3 boosts. The slow player (skill 0) never boosts, looks only about
 * 10 ticks ahead, pays attention a quarter of the time (so it hits things),
 * never chases fish and never dives.
 */
export const PROFILE_SKILL: Readonly<Record<Exclude<DriverProfile, 'skilled'>, { readonly skill: number; readonly boostDiv: number }>> = {
  average: { skill: 45, boostDiv: 45 },
  slow: { skill: 0, boostDiv: 100 },
};

/** The actions a driver of `profile` takes in `seat` at the current tick. */
export function profileInputs(state: RaceState, seat: number, profile: DriverProfile): InputEvent[] {
  if (profile === 'skilled') return expertInputs(state, seat);
  const seal = state.seals[seat];
  if (state.phase !== 'racing' || seal === undefined || seal.finishTick >= 0) return [];
  const { skill, boostDiv } = PROFILE_SKILL[profile];
  return toInputs(state, seat, decide(state, seal, skill, false, botPlan(state.config.seed, seat, skill), boostDiv));
}
