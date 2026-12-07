/**
 * Seal Race simulation contract (v1, step 1: offline playable core).
 *
 * The simulation is the referee: every result-affecting quantity lives here,
 * as INTEGERS only (no floats, no Math.sin/sqrt/random), so the same config and
 * the same inputs give the same result, bit for bit, in every browser and in
 * Node. Rendering is a separate layer that reads this state and interpolates.
 *
 * Geometry is 1-D for the simulation: a seal is at distance `s` along the
 * track and in one of five lanes. Curves, banking and drops are presentation
 * only (the renderer maps `s` to a 3-D point on the track spline); they never
 * feed back into the result. Slope does: each section carries an integer
 * acceleration.
 *
 * Units
 *   distance  : millimetres (1 m = 1000)              -> FP
 *   speed     : millimetres per tick
 *   accel     : millimetres per tick per tick, scaled by ACCEL_SCALE
 *   time      : ticks at TICK_HZ
 *
 * Lanes are numbered 0..LANES-1 from left to right as the racer sees them:
 * 'left' lowers the lane index, 'right' raises it.
 *
 * Changes (additions only, except the boost charges entry)
 *  Ice Canyon: routes (branches off the main track).
 *               - TrackDef.branches (optional; Glacier Run has none) and
 *                 TrackBranch, RouteKind. Route 0 is the main track; branch k
 *                 is route k (TrackDef.branches[k - 1]).
 *               - SealState.route (route id) and SealState.diveArm (branch id
 *                 of an armed dive, or -1). While route > 0, SealState.s is the
 *                 progress along that branch (0..branch.length), not a main
 *                 track distance: use routeMainS / sealRoute (sim.ts) to map it.
 *               - TrackItem.route (items on a branch; absent = main) and
 *                 TrackItem.laneOffset (presentation: lateral nudge inside its lane).
 *               - SectionKind 'canyon' | 'zigzag' | 'lake' | 'waterfall';
 *                 ItemKind 'icicle' | 'boulder' (obstacles, same hit as an ice block).
 *               - RaceEvent 'dive', 'surface' (dive routes) and 'shortcut'
 *                 { enter } (waterfall route).
 *               - SealRaceSim.iceCanyon, SealRaceSim.tracks.
 *  Lucky Flop: SealState.flopTicks (super-boost, stronger than a
 *               normal boost) and RaceEvent 'flop' { good } emitted on every
 *               flop (a bad flop also still emits 'hit' with item -1).
 *  TrackDef.spawnSlots, TrackDef.runout, SpawnSlot.
 *  SealState.vFrac, queuedDir, slickTicks, airTicks, bumpTicks,
 *               trainHeld (all integers / booleans the step needs to carry
 *               between ticks; the renderer may read them, e.g. airTicks > 0
 *               means airborne off a ramp, slickTicks > 0 means on mirror ice).
 *  RaceEvent 'hit' with item = -1 means a failed Lucky Flop
 *               (faceplant), not a track item. A successful flop emits 'boost'.
 *  Track spec update:
 *               - COUNTDOWN_TICKS is 3 s (3-2-1), was 5 s.
 *               - Glacier Run has 8 sections: the fish river S-curve is two
 *                 consecutive 'fish' sections with opposite turnDeg (no new kind).
 *               - TrackSection.flatStart / flatEnd (presentation, mm): flat run
 *                 before the drop starts / after it ends (start ledge, flat finish).
 *               - TrackItem.roll (RollPath): a moving item. RaceState.movers holds
 *                 every moving item's position at state.tick (refreshed by every
 *                 step, countdown included); collisions use that position.
 *                 item.lanes of a rolling item lists every lane it sweeps.
 *               - SealState.steerDelay: mirror ice delays lane changes instead
 *                 of blocking them (see RULES.SLICK_STEER_DELAY, SLICK_LANE_STEP).
 *  Boost charges. BREAKING: stamina removed.
 *               - SealState.stamina and STAMINA_START removed; RULES.STAMINA_MAX,
 *                 FISH_STAMINA, TEAL_STAMINA removed.
 *               - SealState.charges (0..RULES.CHARGES_MAX), chargeProgress
 *                 (0..RULES.CHARGE_PARTS-1), boostTicksLeft, boostTicksTotal;
 *                 CHARGES_START; RULES.CHARGES_MAX, CHARGE_PARTS, FISH_PARTS.
 *               - RULES.BOOST_TICKS is 300 (5 s), was 72.
 *               - SealState.boostTicks is now a deprecated read-only mirror of
 *                 boostTicksLeft (set at the end of each step).
 *  10 seats: SEATS is 10, was 16. Each track
 *               has 10 spawn slots, two rows of five (one pod per lane, pod
 *               0..4); RaceConfig.seats is 1..10.
 *  Catch-up fish and Kaspa coins:
 *               - SeatPickup; TrackDef.catchupFish and TrackDef.coins (optional).
 *               - SealState.catchup (level 0..RULES.CATCHUP_LEVELS), catchupFish
 *                 (extra fish taken; also counted in `fish`), coins and coinTicks.
 *               - RaceState.catchupTaken and coinTaken: per-seat bit sets.
 *               - RaceEvent 'catchup-fish' and 'coin'.
 *  Hop (Space is Hop on every track; the Lucky Flop is removed):
 *               Action 'flop' / 'flop-bad' replaced by 'hop'; SealState.flopUsed /
 *               flopTicks replaced by hopCooldown / hopAir; RaceEvent 'flop' replaced by 'hop'.
 *  The third track is retired: its TrackId, its layout types, the hop-release and
 *               orphan actions, the water / height fields of SealState, its race events and RaceState fields
 *               are gone. Glacier Run and Ice Canyon results and hashes are unchanged.
 *  Final sprint DAG storm: RaceState.stormTick,
 *               SealState.stormCharge / stormBoost / stormGrant, RaceEvent 'storm'
 *               and 'storm-charge'.
 */

export const TICK_HZ = 60;
export const FP = 1000;
export const ACCEL_SCALE = 1000;
export const LANES = 5;
/** Seals per race (was 16). */
export const SEATS = 10;
/**
 * Boost charges each seal starts with (0..RULES.CHARGES_MAX): full. Starting
 * with fewer left whoever got boxed in at the start with no charge while the
 * leaders took every fish (tested with 1 and 2).
 */
export const CHARGES_START = 3;
/** Countdown 3-2-1 on the start platform. */
export const COUNTDOWN_TICKS = 3 * TICK_HZ;

export type TrackId = 'glacier-run' | 'ice-canyon';

/** One player action at one tick. The client sends only these. */
export type Action =
  | 'left'
  | 'right'
  | 'boost'
  | 'dive'
  | 'hop'
  | 'train-on'
  | 'train-off'
  | 'throw';

export interface InputEvent {
  /** Tick at which the action applies (>= the tick it was received). */
  readonly tick: number;
  /** Seat 0..SEATS-1. */
  readonly seat: number;
  readonly action: Action;
}

/** v1: every seal has the same stats. Integers. */
export interface SealStats {
  readonly weight: number;
  readonly grip: number;
  readonly accel: number;
  readonly luck: number;
}

export type SectionKind =
  | 'start'
  | 'downhill'
  | 'hairpin'
  | 'obstacles'
  | 'fish'
  | 'tunnel'
  | 'straight'
  | 'finish'
  | 'canyon'
  | 'zigzag'
  | 'lake'
  | 'waterfall'
  | 'sbends'
  | 'icefield'
  | 'bonus'
  | 'pillars';

export interface TrackSection {
  readonly kind: SectionKind;
  /** Length along the track in mm. */
  readonly length: number;
  /** Gravity along the track in mm/tick^2 * ACCEL_SCALE (downhill > 0). Affects results. */
  readonly slope: number;
  /** Presentation only: total signed turn across the section, in degrees. */
  readonly turnDeg: number;
  /** Presentation only: bank angle at the middle of the section, in degrees. */
  readonly bankDeg: number;
  /** Presentation only: height drop across the section, in mm (positive = goes down). */
  readonly drop: number;
  /** Presentation only: flat run at the start of the section before the drop begins, mm. */
  readonly flatStart?: number;
  /** Presentation only: flat run at the end of the section after the drop ends, mm. */
  readonly flatEnd?: number;
}

export type ItemKind =
  | 'fish'
  | 'teal-fish'
  | 'ice-block'
  | 'snowball'
  | 'log'
  | 'ramp'
  /** A 12 m mega ramp over two lanes: long air for trick combos; the sim lifts off at its lip (item s). */
  | 'mega-ramp'
  | 'dash'
  | 'mirror-ice'
  | 'icicle'
  | 'boulder'
  | 'ice-chunk'
  | 'pillar'
  | 'snowball-pickup';

export interface TrackItem {
  /** Stable index, used for claim bookkeeping. */
  readonly id: number;
  readonly kind: ItemKind;
  /** Distance along the track in mm. */
  readonly s: number;
  /** Lanes it occupies (a log blocks 2). A rolling item lists every lane it sweeps. */
  readonly lanes: readonly number[];
  /** Set on moving items only: how it rolls across the lanes, driven by the tick alone. */
  readonly roll?: RollPath;
  /**
   * Route the item sits on: absent or 0 = the main track, k = branch k. On a
   * branch, `s` is measured along that branch from its start.
   */
  readonly route?: number;
  /**
   * Presentation only: lateral nudge inside its lane, in lane units * FP
   * (350 = 0.35 of a lane towards the higher lane index). Pickup and hits
   * still go by lane.
   */
  readonly laneOffset?: number;
}

/** What a route is: the main track, an underwater dive tunnel, the waterfall shortcut or a cracked-wall passage. */
export type RouteKind = 'main' | 'dive' | 'waterfall' | 'crack';

/**
 * A branch: a separate 1-D route that leaves the main track at `fromS` and
 * rejoins it at `toS`. A seal on a branch has `route` = the branch id and `s`
 * = its progress along the branch (0..length). When it reaches `length` it is
 * back on the main track at toS + the overshoot.
 *
 * Seals on a branch interact only with seals on the same route (bumps,
 * drafting, Seal Train) and only with the branch's own items. Lane changes
 * are limited to `lanes`.
 *
 * Entry
 *   dive      : armed by the 'dive' action in the hole's lane within
 *               RULES.DIVE_WINDOW before fromS; taken on crossing fromS if
 *               the seal is still in that lane. Never by accident.
 *   waterfall : no key: any seal on the main track whose lane (effectiveLane)
 *               is in `lanes` when it crosses fromS takes it.
 */
export interface TrackBranch {
  /** Route id: index in TrackDef.branches + 1 (route 0 is the main track). */
  readonly id: number;
  readonly kind: 'dive' | 'waterfall' | 'crack';
  /** Length of the route, mm. */
  readonly length: number;
  /** Main-track distance where it leaves (the dive hole, the split), mm. */
  readonly fromS: number;
  /** Main-track distance where it rejoins, mm (> fromS). */
  readonly toS: number;
  /** Lanes usable on it, ascending and contiguous. A dive route has one: the hole's lane. */
  readonly lanes: readonly number[];
  /** Gravity along the route, like TrackSection.slope. Affects results. */
  readonly slope: number;
  /** Presentation only: side it runs on, -1 left, 1 right, 0 straight under the track. */
  readonly side: number;
  /** Presentation only: depth below the main track surface, mm (dive tunnels; 0 otherwise). */
  readonly depth: number;
}

/**
 * A rolling item goes back and forth between two lanes at a fixed `s`:
 * a triangle wave over `period` ticks, shifted by `phase` ticks. At
 * (tick + phase) % period = 0 it is at fromLane, at period / 2 at toLane.
 */
export interface RollPath {
  readonly fromLane: number;
  readonly toLane: number;
  /** Ticks for one full there-and-back. Even, > 0. */
  readonly period: number;
  readonly phase: number;
}

/** Where a moving item is at the state's current tick (renderer reads this). */
export interface MoverState {
  /** TrackItem id. */
  readonly item: number;
  /** Distance along the track, mm. */
  s: number;
  /** Lateral position as lane * FP (fractional between lanes, 2500 = half way from 2 to 3). */
  laneX: number;
}

/** One start pod. SEATS (10) per track: two rows of five, one per lane. */
export interface SpawnSlot {
  /** Lane the seal starts in (several pods share a lane). */
  readonly lane: number;
  /** Start distance along the track, mm. */
  readonly s: number;
  /** Presentation only: 0 = front row, 1 = back row. */
  readonly row: number;
  /** Presentation only: pod index 0..4 across the width, left to right (one per lane). */
  readonly pod: number;
}

/**
 * A per-seat pickup: a catch-up fish or a Kaspa coin.
 * Every seal can take each one once; taking it never removes it for the
 * others. Taken like a fish: crossing `s` on `route` in `lane` (the lane it is
 * leaving or arriving into both count), not while airborne, except `air`
 * coins, which only an airborne seal takes.
 */
export interface SeatPickup {
  /** Index in its list (TrackDef.catchupFish or TrackDef.coins). */
  readonly id: number;
  /** Distance along `route`, mm. */
  readonly s: number;
  readonly lane: number;
  /** Absent or 0 = the main track, k = branch k. */
  readonly route?: number;
  /** Catch-up fish only: the catch-up level a seal needs to see and take it, 1..RULES.CATCHUP_LEVELS. */
  readonly tier?: number;
  /** Coins only: hangs in the air over a ramp's landing; only an airborne seal takes it. */
  readonly air?: boolean;
}

export interface TrackDef {
  readonly id: TrackId;
  readonly name: string;
  readonly sections: readonly TrackSection[];
  readonly items: readonly TrackItem[];
  /** Sum of section lengths, mm. The finish line is at `length`. */
  readonly length: number;
  /** Start pods, index = slot. The race seed shuffles seats onto slots. */
  readonly spawnSlots: readonly SpawnSlot[];
  /**
   * Presentation: the track continues this far (mm) past the finish line.
   * Finished seals glide to a stop inside it; their `s` never exceeds length + runout.
   */
  readonly runout: number;
  /** Branch routes (dive tunnels, shortcuts). Absent = main track only. branches[k - 1].id = k. */
  readonly branches?: readonly TrackBranch[];
  /** Catch-up fish, in s order per route. Absent = none. */
  readonly catchupFish?: readonly SeatPickup[];
  /** Kaspa coins, in s order per route. Absent = none. */
  readonly coins?: readonly SeatPickup[];
}

export interface RaceConfig {
  readonly track: TrackDef;
  /** Seats in use, 1..SEATS (10). Seats >= humans are bots in the offline build. */
  readonly seats: number;
  /** Seed for spawn order and bots. An integer, never Math.random. */
  readonly seed: number;
  /**
   * Seats driven by people (ascending). Turns on the race-ending rules: the
   * finish window after the first human finisher, AFK auto-drive, DNF.
   * Absent = the old rule (the race ends when all have finished or at the hard
   * cap; no AFK). Offline the player's seat, online every human seat.
   */
  readonly humans?: readonly number[];
}

export type SealAnim = 'ready' | 'slide' | 'boost' | 'bump' | 'spin' | 'dive' | 'victory';

export interface SealState {
  readonly seat: number;
  /** Distance along the track, mm. */
  s: number;
  /** Speed, mm/tick. */
  v: number;
  /** Current (target) lane 0..4. */
  lane: number;
  /** Lane it is moving from (== lane when settled). */
  laneFrom: number;
  /** Lane-change progress 0..FP (FP = arrived). */
  laneT: number;
  /** Boost charges held, 0..RULES.CHARGES_MAX. The 'boost' action spends one. */
  charges: number;
  /** Sub-units toward the next charge, 0..RULES.CHARGE_PARTS-1 (always 0 at CHARGES_MAX). */
  chargeProgress: number;
  /** Ticks left of the running boost (charge or teal fish), 0 = not boosting. */
  boostTicksLeft: number;
  /** Length of the running boost (RULES.BOOST_TICKS, or TEAL_BOOST_TICKS for a teal-only boost); 0 when not boosting. */
  boostTicksTotal: number;
  /**
   * DEPRECATED read-only mirror of boostTicksLeft, written at the end of every
   * step so older renderer code keeps working. Not hashed; writing it has no
   * effect. Use boostTicksLeft.
   */
  boostTicks: number;
  /** > 0 while spun out / slowed by a hit. */
  stunTicks: number;
  fish: number;
  /** Ticks until the next hop is allowed (0 = ready). */
  hopCooldown: number;
  /** True while the current air time is a hop (not a ramp): the seal steers, and no tricks. */
  hopAir: boolean;
  /** Seat it is towing behind (Seal Train), or -1. */
  trainWith: number;
  /** Tick it crossed the finish, or -1. */
  finishTick: number;
  anim: SealAnim;
  /** Sub-mm/tick speed remainder, in mm/tick * ACCEL_SCALE units (0..ACCEL_SCALE-1). */
  vFrac: number;
  /** Queued lane change: -1 left, 1 right, 0 none (at most one queued). */
  queuedDir: number;
  /** > 0 while sliding on mirror ice: low drag, higher top speed, lane changes delayed and slower. */
  slickTicks: number;
  /** > 0 while a lane change asked for on mirror ice waits to start (slide-out delay). */
  steerDelay: number;
  /** > 0 while airborne off a ramp: no steering, passes over items. */
  airTicks: number;
  /** > 0 while a dash panel's (or a landed trick's) burst runs (dash panels and ramp tricks). */
  dashTicks: number;
  /** Ramp trick: 0 none, 1 done in the air (pays a burst on landing), 2 pressed too late this jump (no burst). */
  trick: number;
  /**
   * Trick style (the arrow keys are the tricks): trickKind 0 barrel roll (flop key), 1 corkscrew left,
   * 2 corkscrew right, 3 backflip (down), 4 front flip (up). All pay the same; only the look differs. airDir is
   * unused since the arrows became the tricks (kept 0 for the state layout).
   */
  airDir: number;
  trickKind: number;
  /**
   * Trick combos: air ticks at take-off (AIR_TICKS, or MEGA_AIR_TICKS off a mega ramp); tricks landed
   * or under way this jump (0..COMBO_MAX); ticks left of the trick spinning now and that spin's length.
   */
  airMax: number;
  combo: number;
  trickTicks: number;
  trickDur: number;
  /** Stick the landing: 0 not pressed, 1 dive key in the last LAND_WINDOW_TICKS of air (extra burst), 2 pressed too early. */
  land: number;
  /** > 0 for a few ticks after a Belly Bump (as mover or target). */
  bumpTicks: number;
  /** Seal Train key held (Shift). */
  trainHeld: boolean;
  /**
   * Seal Train state for the HUD (set at the end of every step): 'none';
   * 'ready' (a seal in link range ahead, Shift not held); 'linking' (linked,
   * still tucking into the leader's lane); 'linked'; 'slingshot' (the burst
   * after a release).
   */
  trainState: TrainState;
  /** Ticks linked in the current link (0 when not linked). The link meter is trainMeter(seal). */
  trainTicks: number;
  /** Ticks until the follower copies the leader's lane (0 = nothing pending). */
  trainDelay: number;
  /** > 0 while a slingshot burst lasts. */
  slingTicks: number;
  /** > 0 while the slingshot recharges. */
  slingCooldown: number;
  /** Train limits: ticks before a new link is allowed (after any link ends; the HUD shows "cooling"). */
  trainCooldown: number;
  /** Ticks the current link has left before it lets go by itself (0 when not linked). */
  trainMaxLeft: number;
  /** Repeat count of the current link behind the same leader: 0 first, 1 second, 2 third or more (bonus RULES.TRAIN_REPEAT_PCT). */
  trainRepeat: number;
  /** Leader of the last link that ended, or -1, and the tick it ended (for the repeat rule). */
  trainLastLeader: number;
  trainLastAt: number;
  /** Interaction pack: a held snowball (0 or 1); 'throw' lobs it. */
  snowball: number;
  /** The seat that bumped this seal last (its revenge mark), or -1; cleared after markTicks or when used. */
  mark: number;
  markTicks: number;
  /** Targeted knocks landed this race (at most RULES.KNOCK_CAP). */
  knocks: number;
  /** Train-streak rewards earned this race (at most RULES.STREAK_CAP). */
  streakRewards: number;
  /** The leader this seal slingshotted off (for "Thanks for the ride!"), or -1, and the tick. */
  slingFrom: number;
  slingAt: number;
  /** Route it is on: 0 = main track, k = TrackDef.branches[k - 1]. `s` is measured along this route. */
  route: number;
  /** Branch id of a dive armed by the 'dive' key (taken at the hole if still in its lane), or -1. */
  diveArm: number;
  /**
   * Split checkpoints passed so far (0..K, K = sections - 1). Checkpoint k is
   * the main-track start of section k + 1 (checkpointsOf(track)[k]).
   */
  checkpoint: number;
  /** splits[k] = tick checkpoint k was crossed, or -1. Race time = (tick + 1 - COUNTDOWN_TICKS) / TICK_HZ, as the finish. */
  splits: number[];
  /** Human seats: racing ticks since this seat's last input (0 for bots and when humans is unset). */
  idleTicks: number;
  /** Human seat silent for RULES.AFK_IDLE_TICKS: flagged AFK (the HUD warns). */
  afk: boolean;
  /** Being driven by the standard bot after RULES.AFK_GRACE_TICKS more of silence; any input of the seat ends it. */
  auto: boolean;
  /** Ticks this seat was auto-driven in total (> 0 = "auto" in results; not prize-eligible). */
  autoTicks: number;
  /** Did not finish: still racing when the race ended (window or hard cap). */
  dnf: boolean;
  /** Catch-up level 0..RULES.CATCHUP_LEVELS: the extra fish of tier <= this are there for this seal (0 for the leader). */
  catchup: number;
  /** Catch-up fish taken this race (each is also counted in `fish`). */
  catchupFish: number;
  /** Kaspa coins taken this race. */
  coins: number;
  /** > 0 while a coin's tiny glide lasts (RULES.COIN_TICKS). */
  coinTicks: number;
  /** DAG storm: 1 while one of `charges` is the storm charge (spent first). */
  stormCharge: number;
  /** The running boost is the storm charge's: no push while level with or ahead of every other seal. */
  stormBoost: boolean;
  /** The storm grant: 0 none, 1 got the storm charge, 2 was due one but was full (lost). */
  stormGrant: number;
}

/** A charge knocked loose by a targeted bump: a grabbable fish on the track until claimed or `expires`. */
export interface DropState {
  readonly id: number;
  readonly route: number;
  /** Position along `route`, mm. */
  readonly s: number;
  readonly lane: number;
  /** Charge parts it gives. */
  readonly parts: number;
  /** Tick it disappears. */
  readonly expires: number;
  /** Seat it was knocked from. */
  readonly from: number;
}

/** A thrown snowball in flight. */
export interface ProjectileState {
  readonly id: number;
  /** Thrower. */
  readonly seat: number;
  readonly route: number;
  /** Along `route`, mm. */
  s: number;
  /** Lateral position, lane * FP. */
  laneX: number;
  /** Lateral drift per tick (lane * FP units). */
  readonly dLaneX: number;
  /** Speed along the route, mm/tick. */
  readonly v: number;
  ticksLeft: number;
}

export type TrainState = 'none' | 'ready' | 'linking' | 'linked' | 'slingshot' | 'cooling';

export type RaceEvent =
  | { readonly type: 'start'; readonly tick: number }
  | { readonly type: 'boost'; readonly tick: number; readonly seat: number }
  | { readonly type: 'hop'; readonly tick: number; readonly seat: number }
  | { readonly type: 'bump'; readonly tick: number; readonly by: number; readonly target: number }
  | { readonly type: 'fish'; readonly tick: number; readonly seat: number; readonly item: number; readonly teal: boolean }
  | { readonly type: 'hit'; readonly tick: number; readonly seat: number; readonly item: number }
  | { readonly type: 'ramp'; readonly tick: number; readonly seat: number; readonly item: number }
  | { readonly type: 'dash'; readonly tick: number; readonly seat: number; readonly item: number }
  | { readonly type: 'trick'; readonly tick: number; readonly seat: number; readonly ok: boolean; readonly kind: number; readonly combo: number }
  /** Landed while a combo trick was still spinning: a spin-out. */
  | { readonly type: 'wipeout'; readonly tick: number; readonly seat: number }
  | { readonly type: 'stick'; readonly tick: number; readonly seat: number; readonly ok: boolean }
  | { readonly type: 'trickLand'; readonly tick: number; readonly seat: number }
  | { readonly type: 'finish'; readonly tick: number; readonly seat: number; readonly place: number }
  /** Linked behind `leader` (Seal Train). */
  | { readonly type: 'train-link'; readonly tick: number; readonly seat: number; readonly leader: number }
  /** Released Shift after a long enough link: the slingshot burst starts. */
  | { readonly type: 'train-slingshot'; readonly tick: number; readonly seat: number }
  /** A targeted bump knocked a charge loose from `target` as drop `drop`. */
  | { readonly type: 'bump-knock'; readonly tick: number; readonly by: number; readonly target: number; readonly drop: number }
  /** `seat` grabbed drop `drop` (`parts` charge parts). */
  | { readonly type: 'drop-claim'; readonly tick: number; readonly seat: number; readonly drop: number; readonly parts: number }
  /** `seat` took a snowball pickup (track item `item`). */
  | { readonly type: 'pickup'; readonly tick: number; readonly seat: number; readonly item: number }
  /** `seat` threw snowball `id`. */
  | { readonly type: 'throw'; readonly tick: number; readonly seat: number; readonly id: number }
  /** Snowball `id` thrown by `seat` hit `target`. */
  | { readonly type: 'snow-hit'; readonly tick: number; readonly seat: number; readonly target: number; readonly id: number }
  /** Snowball `id` thrown by `seat` fell without hitting anyone. */
  | { readonly type: 'snow-miss'; readonly tick: number; readonly seat: number; readonly id: number }
  /** `seat` bumped its mark `target` back: a mini-boost. */
  | { readonly type: 'revenge'; readonly tick: number; readonly seat: number; readonly target: number }
  /** Another STREAK_TICKS linked with `partner`: a small charge reward for `seat`. */
  | { readonly type: 'train-streak'; readonly tick: number; readonly seat: number; readonly partner: number; readonly seconds: number }
  /** "Thanks for the ride!": `seat` slingshotted past `leader`, who pulled it. */
  | { readonly type: 'train-thanks'; readonly tick: number; readonly seat: number; readonly leader: number }
  /** Crossed split checkpoint `checkpoint` (the start of section checkpoint + 1). */
  | { readonly type: 'split'; readonly tick: number; readonly seat: number; readonly checkpoint: number }
  /** Went underwater at a dive hole onto dive route `route`. */
  | { readonly type: 'dive'; readonly tick: number; readonly seat: number; readonly route: number }
  /** A human seat went AFK ('idle', after RULES.AFK_IDLE_TICKS), is now auto-driven ('auto') or took control back ('back'). */
  | { readonly type: 'afk'; readonly tick: number; readonly seat: number; readonly state: 'idle' | 'auto' | 'back' }
  /** `seat` took catch-up fish `item` (an index in TrackDef.catchupFish). */
  | { readonly type: 'catchup-fish'; readonly tick: number; readonly seat: number; readonly item: number }
  /** `seat` took Kaspa coin `coin` (an index in TrackDef.coins). */
  | { readonly type: 'coin'; readonly tick: number; readonly seat: number; readonly coin: number }
  /** The final sprint DAG storm started (once per race). */
  | { readonly type: 'storm'; readonly tick: number }
  /** `seat` got the storm charge (`kept` false: it was full, the charge is lost). */
  | { readonly type: 'storm-charge'; readonly tick: number; readonly seat: number; readonly kept: boolean }
  /** Came up from dive route `route` back onto the main track. */
  | { readonly type: 'surface'; readonly tick: number; readonly seat: number; readonly route: number }
  /** Entered (enter = true) or left (false) a waterfall shortcut route. */
  | { readonly type: 'shortcut'; readonly tick: number; readonly seat: number; readonly route: number; readonly enter: boolean };

export type RacePhase = 'countdown' | 'racing' | 'finished';

export interface RaceState {
  readonly config: RaceConfig;
  tick: number;
  phase: RacePhase;
  seals: SealState[];
  /**
   * claimed[itemId] = seat that claimed it, or -1. Fish: first valid claim
   * wins. A claimed fish comes back (claimed = -1 again) RULES.FISH_RESPAWN_TICKS
   * after it was taken, so the seals behind a leader still find fish.
   */
  claimed: number[];
  /** claimedAt[itemId] = tick the fish was claimed, or -1 (same length as claimed). */
  claimedAt: number[];
  /** Finish order, seats. When the race is over: every seat, finishers first, then DNF. */
  order: number[];
  /** Tick the first human crossed the line (starts the finish window), or -1. */
  firstHumanFinish: number;
  /** Events produced by the LAST step only (renderer/audio hooks). */
  events: RaceEvent[];
  /** Moving items at state.tick, one per item with a `roll`, in item id order. */
  movers: MoverState[];
  /** Interaction pack: knocked-loose charges on the track (render as fish). */
  drops: DropState[];
  /** Interaction pack: snowballs in flight. */
  snowballs: ProjectileState[];
  /** Next id for a drop or a snowball. */
  nextId: number;
  /** Linked ticks per pair of seats: trainStreak[min * seats + max]. */
  trainStreak: number[];
  /** Last knock tick per ordered pair: knockAt[bumper * seats + victim], or -1. */
  knockAt: number[];
  /**
   * Catch-up fish taken, per seat: a bit set of PICKUP_BITS bits per word,
   * pickupWords(catchupFish.length) words per seat, seat-major.
   */
  catchupTaken: number[];
  /** Kaspa coins taken, per seat: the same layout as catchupTaken over TrackDef.coins. */
  coinTaken: number[];
  /** Tick the final sprint DAG storm started, or -1 (once per race). */
  stormTick: number;
}

/** Bits used per word of a per-seat pickup bit set (small integers, safe in every engine). */
export const PICKUP_BITS = 30;
/** Words per seat for `count` pickups. */
export function pickupWords(count: number): number {
  return Math.ceil(count / PICKUP_BITS);
}

/** The public API the package exports from src/index.ts. */
export interface SealRaceSim {
  createRace(config: RaceConfig): RaceState;
  /**
   * Advance exactly one tick. `inputs` are the actions for THIS tick
   * (any order; the sim sorts them canonically: seat asc, then action order
   * as listed in `Action`). Mutates and returns `state`.
   */
  step(state: RaceState, inputs: readonly InputEvent[]): RaceState;
  /** Deterministic hash of everything result-affecting (FNV-1a over integers), hex. */
  hashState(state: RaceState): string;
  /** Re-run a race from config + full input log until finished (or maxTicks). */
  replay(config: RaceConfig, inputs: readonly InputEvent[], maxTicks?: number): { state: RaceState; hash: string };
  /** Deterministic bot: the actions seat `seat` takes at the current tick. */
  botInputs(state: RaceState, seat: number): InputEvent[];
  /** Built-in tracks. */
  glacierRun: TrackDef;
  iceCanyon: TrackDef;
  /** Every built-in track by id. */
  tracks: Readonly<Record<TrackId, TrackDef>>;
}
