/**
 * Auto quality, between races: what Auto learns from each race.
 *
 *  - Demotion: in 2 of the last 3 races on this tier the ladder spent > 40 % of the race in its
 *    demotion zone, or > 8 % of frames missed: one tier down for the next race.
 *  - Promotion by measured headroom: on a display faster than 60 Hz the frame intervals show what a frame
 *    really costs. One clean race (rung 0, < 1 % misses, frame rate not capped) whose 90th percentile
 *    interval, times the next tier's cost ratio (probeModel.ts, the heavier track), fits the share of the
 *    60 fps budget the probe uses (FIT_SHARE; ULTRA_SHARE for ULTRA): one tier up for the next race.
 *  - Promotion: 2 races in a row that never left rung 0 with < 1 % misses: the next lobby re-probes
 *    at the next tier, and promotes only if the prediction fits. ULTRA only from HIGH.
 *  - Clean floor: Auto never goes below a tier the last race measured clean (rung 0, < 1 % misses):
 *    not by a demotion, not by a lobby probe, not by the prior after a new probe table. A probe is a
 *    2-second guess; a whole race is a measurement.
 *  - Flip-flop lock: two tier changes in opposite directions within 5 races lock the tier for 10 races.
 *  - 30 fps cap (frame rate on Auto): two races in a row on LOW at the last rung still missing > 15 %
 *    of frames.
 *
 * Only ever for the Auto setting: a player's own pick is never changed. Pure, unit-tested.
 */
import type { QualityTier } from '../look/profile.ts';
import { FIT_SHARE, ULTRA_SHARE, tierCostRatio } from './probeModel.ts';

export const TIER_ORDER: readonly QualityTier[] = ['low', 'medium', 'high', 'ultra'];
const rank = (t: QualityTier) => TIER_ORDER.indexOf(t);

export interface RaceRecord {
  tier: QualityTier;
  missPct: number;
  rungMax: number;
  rungP50: number;
  /** Share of race time in the tier's demotion zone (its last two rungs). */
  deepShare: number;
  /** At the ladder's last rung at some point. */
  atBottom: boolean;
  /** Race number (counts every race on this device). */
  n: number;
  /** 90th percentile frame interval at full quality (ms; 0 = too few frames). */
  p90Ms?: number;
  /** Display refresh (Hz) during the race, and the 30 fps cap. */
  hz?: number;
  capped?: boolean;
}

export interface TierChange {
  dir: 1 | -1;
  /** Race number when it happened. */
  n: number;
}

export interface LearnState {
  tier: QualityTier;
  races: RaceRecord[];
  changes: TierChange[];
  /** No Auto tier change before this race number (flip-flop lock). */
  lockUntil: number;
  /** The frame rate setting is Auto and the cap is not on yet. */
  capAllowed: boolean;
}

export interface Decision {
  /** Move to this tier for the next race. */
  tier?: QualityTier;
  /** Re-probe in the next lobby for a promotion to this tier. */
  probeFor?: QualityTier;
  /** Turn the 30 fps cap on. */
  cap?: boolean;
  /** The lock this decision set (race number), if any. */
  lockUntil?: number;
  why?: string;
}

export const DEMOTE_DEEP_SHARE = 0.4;
export const DEMOTE_MISS_PCT = 8;
export const PROMOTE_MISS_PCT = 1;
export const CAP_MISS_PCT = 15;
export const FLIP_WINDOW = 5;
export const FLIP_LOCK = 10;
/** Measured headroom needs a display this fast: at 60 Hz every interval is the vsync and shows no headroom. */
export const HEADROOM_MIN_HZ = 90;
const BUDGET_60_MS = 1000 / 60;

/** The tier a clean race's measured frame time says fits (one step up), or null. */
export function headroomTier(r: RaceRecord): QualityTier | null {
  if (r.tier === 'ultra' || r.capped || !isClean(r) || !r.p90Ms || !r.hz || r.hz < HEADROOM_MIN_HZ) return null;
  const to = TIER_ORDER[rank(r.tier) + 1]!;
  const share = to === 'ultra' ? ULTRA_SHARE : FIT_SHARE;
  return r.p90Ms * tierCostRatio(r.tier, to) <= share * BUDGET_60_MS ? to : null;
}

const isBad = (r: RaceRecord) => r.deepShare > DEMOTE_DEEP_SHARE || r.missPct > DEMOTE_MISS_PCT;
export const isClean = (r: RaceRecord) => r.rungMax === 0 && r.missPct < PROMOTE_MISS_PCT;

/** The tier the last race measured clean (capped at HIGH: ULTRA is only ever reached by promotion), or null. */
export function cleanFloor(races: readonly RaceRecord[]): QualityTier | null {
  const last = races[races.length - 1];
  if (!last || !isClean(last)) return null;
  return rank(last.tier) > rank('high') ? 'high' : last.tier;
}

/** A tier from the probe or the prior, never below the clean floor. */
export function atLeastClean(t: QualityTier, races: readonly RaceRecord[]): QualityTier {
  const floor = cleanFloor(races);
  return floor && rank(floor) > rank(t) ? floor : t;
}

/** After a race (its record is already the last of `s.races`): what Auto does next. */
export function decideAfterRace(s: LearnState): Decision {
  const races = s.races;
  const last = races[races.length - 1];
  if (!last) return {};
  const n = last.n;
  const same = races.filter((r) => r.tier === s.tier).slice(-3);
  // the 30 fps cap: LOW at the bottom of its ladder and still missing frames, twice in a row
  const two = races.slice(-2);
  if (s.capAllowed && two.length === 2 && two.every((r) => r.tier === 'low' && r.atBottom && r.missPct > CAP_MISS_PCT)) {
    return { cap: true, why: 'LOW at its last rung still missed frames in 2 races' };
  }
  if (n < s.lockUntil) return {};
  // the clean floor: a demotion never follows a clean race on this tier
  if (rank(s.tier) > 0 && same.filter(isBad).length >= 2 && !(last.tier === s.tier && isClean(last))) {
    const to = TIER_ORDER[rank(s.tier) - 1]!;
    return withFlipLock(s, -1, n, { tier: to, why: `2 of the last ${same.length} races on ${s.tier} needed the last rungs or missed frames` });
  }
  const up = last.tier === s.tier ? headroomTier(last) : null;
  if (up) {
    const why = `measured headroom: 90 % of frames within ${last.p90Ms} ms at ${last.hz} Hz on ${s.tier}`;
    return withFlipLock(s, 1, n, { tier: up, why });
  }
  const lastTwo = same.slice(-2);
  if (s.tier !== 'ultra' && lastTwo.length === 2 && lastTwo.every(isClean) && two.every((r) => r.tier === s.tier)) {
    return { probeFor: TIER_ORDER[rank(s.tier) + 1]!, why: '2 clean races at full quality' };
  }
  return {};
}

/** A promotion confirmed by the probe (or a demotion): apply the flip-flop lock rule. */
export function withFlipLock(s: LearnState, dir: 1 | -1, n: number, d: Decision): Decision {
  const recent = s.changes.filter((c) => n - c.n < FLIP_WINDOW);
  if (!recent.some((c) => c.dir !== dir)) return d;
  // a flip-flop settles on the LOWER of the two tiers: a demotion goes ahead, a promotion does not
  const why = `${d.why ?? ''} (flip-flop: tier locked for ${FLIP_LOCK} races)`;
  return dir < 0 ? { ...d, lockUntil: n + FLIP_LOCK, why } : { lockUntil: n + FLIP_LOCK, why };
}
