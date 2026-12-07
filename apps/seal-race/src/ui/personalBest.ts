/**
 * The player's best finish per track on this browser (the track picker's "Best" and the after-race PB badge). Kept in
 * localStorage; a finished race is counted once (by the race's results object).
 */
import type { TrackId } from '../store';

const key = (track: string): string => `sealRace.best.${track}`;

export function bestOf(track: TrackId): number | null {
  try {
    const v = Number(localStorage.getItem(key(track)));
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

export interface PbResult { pb: boolean; prev: number | null }

const seen = new WeakMap<object, PbResult>();

/** Count one finish (`timeS`) of the race whose results are `race`; `pb` when it beat an earlier best. */
export function countFinish(race: object, track: TrackId, timeS: number | null): PbResult {
  const was = seen.get(race);
  if (was) return was;
  const prev = bestOf(track);
  const better = timeS !== null && timeS > 0 && (prev === null || timeS < prev - 1e-6);
  if (better) { try { localStorage.setItem(key(track), timeS.toFixed(3)); } catch { /* private mode */ } }
  // a badge only for beating an earlier best (the first finish on a track is just the first)
  const pb = better && prev !== null;
  const r = { pb, prev };
  seen.set(race, r);
  return r;
}
