/**
 * Every tuning number of the race, in simulation units (mm, ticks,
 * mm/tick, and mm/tick^2 * ACCEL_SCALE for accelerations). Integers only.
 * docs/GAME_DESIGN.md lists the same numbers in m/s and seconds.
 *
 * Handy conversions at TICK_HZ = 60:
 *   1 mm/tick                 = 0.06 m/s
 *   1000 accel units          = 1 mm/tick^2 = 3.6 m/s^2
 */
export const RULES = {
  /** Flipper push every racing tick (flat-ground acceleration). */
  PUSH: 500,
  /** Quadratic drag: drag = v * v / DRAG_DIV accel units (sets the terminal speed per slope). */
  DRAG_DIV: 80,
  /** Top speed without boost: 325 mm/tick = 19.5 m/s. */
  MAX_V: 325,
  /** Above the current cap, speed bleeds off by 1/OVER_CAP_DIV of the excess per tick. */
  OVER_CAP_DIV: 16,

  /**
   * Boost: spends 1 charge for BOOST_TICKS (5 s) of extra
   * acceleration and a higher cap. Retuned for the 90 s tracks (was 2400 /
   * 375 on the 30 s tracks) so that boosting well is worth more: one 5 s
   * boost saves about 1 s at racing speed.
   */
  BOOST_ACCEL: 3600,
  /** Boost cap, mm/tick (400 = 24 m/s). */
  BOOST_MAX_V: 400,
  BOOST_TICKS: 300,
  /** Boost charges a seal can hold (the HUD's charge dots). Start: CHARGES_START (types.ts). */
  CHARGES_MAX: 3,
  /**
   * Sub-units of one charge: a golden fish gives FISH_PARTS of CHARGE_PARTS
   * (15 golden fish = 1 charge on the 90 s tracks; it was 3 on the 30 s ones).
   */
  CHARGE_PARTS: 15,

  /** Lane change: laneT climbs by LANE_STEP per tick, so 0 -> FP takes 12 ticks (200 ms). */
  LANE_STEP: 84,

  /** Belly Bump: a seal in the target lane within this distance (mm) is alongside. */
  BUMP_RANGE: 1200,
  /** Target keeps this % of its speed when shoved one lane over. */
  BUMP_SLOW_PCT: 75,
  /** Target keeps this % when it is pinned against the wall instead. */
  BUMP_WALL_SLOW_PCT: 60,
  /**
   * Ticks the 'bump' anim shows on mover and target (0.5 s). While it shows,
   * the seal cannot be bumped again: no pile-ons, no ping-pong.
   */
  BUMP_ANIM_TICKS: 30,

  /** Ice block, snowball, log, icicle, boulder, ice chunk, pillar: stun 1 s and keep 30 % of speed (was 0.7 s and 40 %). */
  STUN_TICKS: 60,
  HIT_SLOW_PCT: 30,

  /**
   * Mirror ice: 0.75 s with half drag and +30 mm/tick (1.8 m/s) on the cap, so
   * speed carries. Steering is delayed, not blocked: a lane change asked for on
   * the ice starts after SLICK_STEER_DELAY ticks (the slide-out) and runs at
   * SLICK_LANE_STEP (24 ticks, double the normal 12). One lane only while on
   * the ice: no second change can be queued. Each patch covers one lane.
   */
  SLICK_TICKS: 45,
  SLICK_MAX_BONUS: 30,
  SLICK_STEER_DELAY: 10,
  SLICK_LANE_STEP: 42,

  /**
   * Rolling items: a seal crossing a mover's `s` is hit when its lateral
   * position (lane * FP, interpolated through a lane change) is within this
   * many lane units of the mover's laneX (0.6 lane: ball half-width + seal half-width).
   */
  MOVER_HIT_HALF: 600,

  /** Ramp: airborne 0.5 s (no steering, flies over items) and +20 mm/tick (1.2 m/s). */
  AIR_TICKS: 30,
  RAMP_BONUS: 20,

  /**
   * Dash panels and ramp tricks. A dash panel (item 'dash') gives DASH_TICKS of DASH_ACCEL more push
   * and DASH_CAP_BONUS more cap; panels never vanish, every seal can use each. A trick is the flop key pressed in the
   * air off a ramp with at least TRICK_LATE_TICKS of air left: on landing it pays TRICK_TICKS of the same burst.
   * Pressed later than that it does nothing (no burst, no penalty). About 1-2 m for a panel or a landed trick,
   * against 22-35 m for a boost: skill, not a power-up.
   */
  DASH_TICKS: 30,
  DASH_ACCEL: 3000,
  DASH_CAP_BONUS: 40,
  TRICK_LATE_TICKS: 6,
  TRICK_TICKS: 24,
  /**
   * Stick the landing: the dive key pressed in the last LAND_WINDOW_TICKS of air (about 0.17 s) adds
   * STICK_TICKS of the same burst on landing (on top of a landed trick's). Pressed earlier: nothing, no penalty.
   */
  LAND_WINDOW_TICKS: 10,
  STICK_TICKS: 14,
  /**
   * Mega ramps and trick combos. Off a mega ramp the air lasts MEGA_AIR_TICKS (1.1 s). A trick spins
   * for TRICK_SPIN_TICKS; once it has finished another may start, up to COMBO_MAX a jump (mega ramps only: off a
   * normal ramp only the first counts). Each trick after the first adds COMBO_TICKS to the landing burst. Landing
   * while a 2nd or 3rd trick is still spinning is a wipeout: WIPEOUT_STUN_TICKS spinning, WIPEOUT_SLOW_PCT of the speed kept.
   */
  MEGA_AIR_TICKS: 66,
  /**
   * Faster off a ramp flies further: the air above grows with the launch speed (before RAMP_BONUS)
   * over MAX_V, by up to RAMP_AIR_PCT % at BOOST_MAX_V (a boosted seal) and no more beyond it. At or under MAX_V
   * the air is as above: a mega ramp is 66 ticks at top speed and 85 boosted, a normal ramp 30 and 39.
   */
  RAMP_AIR_PCT: 30,
  /**
   * Clear landings: a hop or a ramp flight never comes down on an obstacle. If it would land with the
   * seal over one (its middle past the obstacle's front face, its tail not yet LAND_CLEAR past the back), the air
   * runs on just long enough to land past it: at most HOP_AIR_MAX ticks of air for a hop, RAMP_CLEAR_MAX more for a
   * ramp flight. SEAL_HALF is the slide seal's half length (about 2 m nose to tail fan). The pillars (6 m and more)
   * cannot be hopped: a hop into one hits it.
   */
  SEAL_HALF: 1000,
  LAND_CLEAR: 1000,
  HOP_AIR_MAX: 60,
  RAMP_CLEAR_MAX: 24,
  TRICK_SPIN_TICKS: 16,
  COMBO_MAX: 3,
  COMBO_TICKS: 16,
  WIPEOUT_STUN_TICKS: 40,
  WIPEOUT_SLOW_PCT: 55,

  /** Drafting: a seal up to 3 m behind another in the same lane slips its wake. */
  DRAFT_RANGE: 3000,
  DRAFT_ACCEL: 240,
  DRAFT_MAX_BONUS: 8,

  /**
   * Seal Train. Shift held with a seal up to TRAIN_RANGE
   * ahead within one lane on the same route links the two. The follower tucks
   * into the leader's lane by itself (a normal lane change, TRAIN_FOLLOW_DELAY
   * after the leader's lane differs) and holds about TRAIN_GAP behind (it
   * cannot close faster than the leader goes while nearer than that). The
   * link holds within TRAIN_HOLD_RANGE; it breaks when Shift is released,
   * either seal is stunned, they are on different routes, one finishes, or the
   * gap grows past TRAIN_HOLD_RANGE. A linked pair never bumps each other.
   */
  TRAIN_RANGE: 5500,
  TRAIN_HOLD_RANGE: 7000,
  TRAIN_GAP: 3400,
  TRAIN_FOLLOW_DELAY: 15,
  /** Follower reward: extra push, and a cap bonus that ramps from MIN to MAX over TRAIN_RAMP_TICKS linked (mm/tick on MAX_V 325: +3 % to +7 %). */
  TRAIN_ACCEL: 100,
  TRAIN_BONUS_MIN: 10,
  TRAIN_BONUS_MAX: 23,
  TRAIN_RAMP_TICKS: 120,
  /** A follower whose leader is itself linked (a train of 3 or more) gets this much more cap, once (no stacking). */
  TRAIN_CHAIN_BONUS: 5,
  /** The leader's pull: extra push and cap (+1.5 %). */
  TRAIN_LEADER_ACCEL: 40,
  TRAIN_LEADER_BONUS: 5,
  /** While linked the follower earns one charge part every TRAIN_PART_TICKS (1/15 of a charge per 1.5 s). */
  TRAIN_PART_TICKS: 90,
  /**
   * Slingshot: releasing Shift after at least TRAIN_SLING_MIN ticks linked
   * gives SLING_TICKS of extra push with a cap between draft and boost; then
   * SLING_COOLDOWN ticks before the next one.
   */
  TRAIN_SLING_MIN: 120,
  SLING_TICKS: 42,
  SLING_ACCEL: 3000,
  SLING_MAX_V: 365,
  SLING_COOLDOWN: 600,
  /**
   * Train limits: no free ride all race. A link lasts at
   * most TRAIN_MAX_LINK ticks, then lets go by itself (a slingshot if it is
   * long enough and recharged, as if Shift were released). After any link
   * ends there is no new link for TRAIN_RELINK_COOLDOWN ticks. Linking again
   * behind the same leader within TRAIN_REPEAT_WINDOW of the last link with it
   * gives TRAIN_REPEAT_PCT of the follower bonus (60 %, then 30 %), and no
   * charge parts on the third time.
   */
  TRAIN_MAX_LINK: 360,
  TRAIN_RELINK_COOLDOWN: 420,
  TRAIN_REPEAT_WINDOW: 1800,
  TRAIN_REPEAT_PCT: [100, 60, 30] as readonly number[],

  /**
   * Interaction pack.
   * Train streak: ticks two seals spend linked as a pair add up over the race;
   * every STREAK_TICKS of it both get STREAK_PARTS charge parts, at most
   * STREAK_CAP rewards per seal per race.
   */
  STREAK_TICKS: 300,
  STREAK_PARTS: 1,
  STREAK_CAP: 6,
  /** "Thanks for the ride!": a slingshot that passes its leader within THANKS_TICKS; the leader gets THANKS_PARTS. */
  THANKS_TICKS: 120,
  THANKS_PARTS: 1,
  /**
   * Targeted bump: the bump knocks KNOCK_PARTS charge parts loose when the
   * victim is level or ahead of the bumper by KNOCK_MIN_AHEAD..BUMP_RANGE (the
   * bumper's nose has just reached its flank) and the bumper is at least
   * KNOCK_SPEED_EDGE faster. Not on a stunned victim; one knock per pair per
   * KNOCK_PAIR_COOLDOWN; at most KNOCK_CAP per bumper per race. The parts drop
   * as a fish DROP_AHEAD ahead in the victim's lane for DROP_TICKS.
   */
  KNOCK_PARTS: 5,
  KNOCK_MIN_AHEAD: 0,
  KNOCK_SPEED_EDGE: 1,
  KNOCK_PAIR_COOLDOWN: 600,
  KNOCK_CAP: 4,
  DROP_AHEAD: 6000,
  DROP_TICKS: 240,
  /**
   * Snowball: a 'snowball-pickup' (respawns after PICKUP_RESPAWN_TICKS) gives one
   * held snowball. 'throw' lobs it from THROW_START ahead of the nose at the
   * thrower's speed + THROW_SPEED for THROW_TICKS (about 25 m in 0.8 s),
   * drifting one lane toward the side the thrower was steering. The first
   * seal in its path (within MOVER_HIT_HALF laterally, SNOW_HIT_LEN along)
   * is stunned SNOW_STUN_TICKS and keeps SNOW_SLOW_PCT of its speed; its
   * boost is paused, not lost.
   */
  PICKUP_RESPAWN_TICKS: 180,
  THROW_START: 1500,
  THROW_SPEED: 520,
  THROW_TICKS: 48,
  SNOW_HIT_LEN: 900,
  SNOW_STUN_TICKS: 18,
  SNOW_SLOW_PCT: 65,
  /** Revenge mark: who bumped you last, for MARK_TICKS; bumping them back gives a REVENGE_BOOST_TICKS mini-boost. */
  MARK_TICKS: 1200,
  REVENGE_BOOST_TICKS: 24,

  /**
   * Golden fish: +FISH_PARTS charge sub-units, +1 fish. Teal fish: +1 full
   * charge, +1 fish and a free TEAL_BOOST_TICKS (0.8 s) boost (no charge spent). At
   * CHARGES_MAX a fish's charge is lost (the fish still counts).
   */
  FISH_PARTS: 1,
  /**
   * A taken fish comes back this many ticks later. Without it the leaders ate
   * every fish and the seals behind never charged again (on a 90 s race the
   * first two seals ended up with every boost).
   */
  FISH_RESPAWN_TICKS: 60,
  TEAL_BOOST_TICKS: 48,

  /**
   * Catch-up fish (gentle). Each track carries a list of
   * extra gold fish (TrackDef.catchupFish, about CATCHUP_PCT % of its fish),
   * each with a tier 1..CATCHUP_LEVELS spread evenly along the track. A seal
   * sees, and can take, the extra fish whose tier is at most its catch-up
   * level (SealState.catchup), worked out every tick from the start-of-tick
   * positions:
   *   - 0 for the front half of the field by race position (places 1..ceil(n/2),
   *     so always 0 for the leader) and for a seal that has finished;
   *   - otherwise floor(gap * CATCHUP_LEVELS / CATCHUP_FULL_GAP), at most
   *     CATCHUP_LEVELS, where gap = the leader's main-track distance minus its
   *     own (mm). So level 1 needs a real gap (CATCHUP_FULL_GAP / LEVELS =
   *     30 m, about 1.5 s), and the full ~25 % needs 150 m (about 7.5 s)
   *     behind. (Tried 100 m: the field closed up about as much, but the best
   *     bots won less often; tools/balance.ts.)
   * Every seal takes each extra fish once at most; they never vanish for the
   * others. An extra fish is worth exactly a gold fish (FISH_PARTS, +1 fish),
   * never more. Set CATCHUP_LEVELS to 0 to switch it off.
   */
  CATCHUP_LEVELS: 5,
  CATCHUP_FULL_GAP: 150_000,
  /**
   * The best racer always wins: no catch-up before the
   * leader is half way (the early gaps are start-grid, first-boost and
   * Ice Canyon dive noise; extra fish taken there were how a catch-up seal
   * sometimes ended up winning: 26.5 % of changed winners on Ice Canyon at
   * first, 1 % with these guards, 0 on Glacier Run; tools/winner.ts), and none
   * in the last third for a seal within CATCHUP_CLEAR_GAP of the leader
   * (about one boost).
   */
  CATCHUP_FROM_PCT: 50,
  CATCHUP_CLEAR_GAP: 40_000,
  /** Extra fish per track as a % of the gold and teal fish on its main track (the track files size their lists by it; tested). */
  CATCHUP_PCT: 25,

  /**
   * Kaspa coins (a tiny speed bonus and a count). Each track carries
   * coin lines (TrackDef.coins). Every seal can take each coin once (coins
   * never vanish for the others, so nobody can grief by collecting); a coin
   * adds 1 to SealState.coins and a tiny glide: COIN_TICKS (0.3 s) of
   * COIN_ACCEL more push and COIN_CAP_BONUS more cap (+1.8 %, 0.36 m/s). The
   * next coin of a line restarts the glide; it never stacks. Measured on a
   * straight (cruising at the cap / below it on a gentle slope): a coin is
   * worth 0.05-0.3 m (3-16 ms), a 5-coin line 0.24-0.82 m (12-46 ms), a
   * gold fish 1.5-2.3 m (77-129 ms, 1/15 of a boost), a boost 22-35 m
   * (1.2-1.9 s). So a whole coin line is worth less than one gold fish
   * (test/pickups.test.ts, docs/GAME_DESIGN.md "Coins").
   * Coins marked `air` hang over a ramp's landing and only an airborne seal takes them.
   */
  COIN_TICKS: 18,
  COIN_ACCEL: 120,
  COIN_CAP_BONUS: 6,

  /**
   * Final sprint DAG storm. Fires once, on the first tick
   * a seal (the leader) starts within STORM_DIST of the finish on the main
   * track (from the start-of-tick positions): a fixed distance, so the moment
   * depends on the leader's position only, never on anyone's speed or
   * presses. 150 m fires at 75 s (median; p10-p90 73-77 s) on both tracks
   * in all-bot fields and with an average player, whose finish (89 s) is
   * then about 14.5 s away. The storm shows for STORM_TICKS (the HUD's
   * 0:15). At that moment every seal in the back half by race position (as
   * the catch-up fish), still racing and at least STORM_MIN_GAP behind the
   * leader, gets one storm charge. A seal already at CHARGES_MAX loses it
   * (3 charges are already 15 s of boost, the whole storm), like a fish at
   * the cap.
   * The best racer always wins: the storm charge is spent first by
   * the next boost press, and while that storm boost runs and its seal is
   * level with or ahead of every other seal, it gets no boost push and a cap
   * of the speed of the seal it caught (the extra speed bleeds off), so it
   * can carry a seal up to 2nd but never into 1st.
   */
  STORM_DIST: 150_000,
  STORM_TICKS: 15 * 60,
  STORM_MIN_GAP: 0,

  /**
   * Hop (Space is Hop on every track; the Lucky Flop is gone). On the ground, not stunned, off cooldown:
   * a short hop of HOP_TICKS (0.45 s, about 8.8 m at full speed). While hopping the seal is airborne (it clears gaps,
   * ground items and other seals) and can still steer; arrow-key tricks stay for ramp air only. HOP_COOLDOWN from
   * the take-off before the next hop, so hopping over every obstacle is not free.
   */
  HOP_TICKS: 27,
  HOP_COOLDOWN: 72,


  /**
   * Dive (Ice Canyon): the 'dive' key arms a dive only in a dive hole's lane
   * and only within this distance before the hole (8 m, about 0.35 s at full
   * speed). Anywhere else it is refused and nothing happens. An armed seal
   * cannot change lanes; it drops in when it crosses the hole still in the
   * hole's lane (a bump out of the lane loses the dive).
   */
  DIVE_WINDOW: 8000,

  /** After the finish line seals keep this % of speed per tick (they glide to a stop). */
  FINISH_GLIDE_PCT: 92,

  /** Hard cap: the race ends 180 s after the start whatever happens (races take about 80-110 s). */
  HARD_CAP_TICKS: 180 * 60,

  /**
   * Race ending (only with RaceConfig.humans set): the race
   * ends when every seal has finished, or this long after the FIRST HUMAN
   * finished, or at the hard cap. Seals still racing then are DNF, ranked
   * behind every finisher by main-track distance, then seat. 30 s: the
   * average-to-slow spread of a 90 s race is ~10-20 s, an idle seal needs ~25-35 s more.
   */
  FINISH_WINDOW_TICKS: 30 * 60,
  /**
   * AFK (only human seats, only with RaceConfig.humans): a seat with no input
   * at all for this long is flagged AFK. A seal never stops on its own (it
   * slides downhill), so input silence is the signal: an idle seal is ~25-35 s
   * slower than the field and steers into every obstacle.
   */
  AFK_IDLE_TICKS: 15 * 60,
  /**
   * After the AFK flag, this long more and the seat is auto-driven by the
   * standard bot (botInputs, the seat's own bot skill) so it reaches the line.
   * Any input from the seat hands control back at once.
   */
  AFK_GRACE_TICKS: 5 * 60,
} as const;
