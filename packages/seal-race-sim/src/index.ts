/**
 * @kasseal/seal-race-sim: the deterministic Seal Race referee.
 * See types.ts for the contract and docs/GAME_DESIGN.md for the rules.
 */
import { botInputs } from './bots.ts';
import { hashState, replay } from './replay.ts';
import { createRace, step } from './sim.ts';
import { glacierRun } from './tracks/glacier-run.ts';
import { iceCanyon } from './tracks/ice-canyon.ts';
import { tracks } from './tracks/index.ts';
import type { SealRaceSim } from './types.ts';

export * from './types.ts';
export { RULES } from './rules.ts';
export { hashInts } from './hash.ts';
export {
  createRace,
  step,
  effectiveLane,
  moverLaneX,
  sealLaneX,
  spawnOrder,
  statsOf,
  ACTION_ORDER,
  DEFAULT_STATS,
  isObstacle,
  branchOf,
  routeKindOf,
  routeLaneRange,
  laneRangeAt,
  isServerAction,
  routeLength,
  routeMainS,
  sealMainS,
  sealRoute,
  routeItems,
  checkpointsOf,
  trainMeter,
  markOf,
  trackPickups,
  routePickups,
  pickupTaken,
  catchupVisible,
  rampAir,
  landHalf,
  clearLanding,
  type PickupKind,
  type SealRouteInfo,
} from './sim.ts';
export { botInputs, expertInputs, profileInputs, PROFILE_SKILL, type DriverProfile, type ExpertOptions, botSkill, BOT_SKILL_MIN, BOT_SKILL_MAX, BOTS_ARE_TEST_ONLY, BOT_LABEL } from './bots.ts';
export { hashState, replay, MAX_RACE_TICKS } from './replay.ts';
export { cloneRace, copyRaceInto, raceSnapshot, restoreRace, type RaceSnapshot } from './snapshot.ts';
export { glacierRun } from './tracks/glacier-run.ts';
export { iceCanyon } from './tracks/ice-canyon.ts';
export { tracks } from './tracks/index.ts';

/** The whole API as one object, checked against the SealRaceSim interface. */
export const sealRaceSim: SealRaceSim = { createRace, step, hashState, replay, botInputs, glacierRun, iceCanyon, tracks };
