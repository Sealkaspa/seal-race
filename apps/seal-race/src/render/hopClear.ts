/**
 * A hop visibly clears what it jumps. The hop's arc is small (HOP_PEAK); over a ground obstacle the
 * seal's belly is lifted to the obstacle's top + HOP_MARGIN while any part of the seal is over it, easing in and out
 * over HOP_EASE. The sim lands a hop with the seal's tail RULES.LAND_CLEAR past the obstacle (clearLanding), so the
 * lift has eased back to the ground by the landing. Heights are the drawn models' (measured in a race):
 * snowball 1.73 m, ice block 1.23 m, ice chunk 1.0 / 1.95 / 1.1 m (boulder, shard, cluster: ObstacleItems picks by
 * item id), log 0.91 m, icicle shards 0.85 m, boulder 2.05 m, slide seal 0.8 m.
 * Pillars cannot be hopped (the sim hits a hop that meets one).
 */
import type { ItemKind, TrackItem } from '../game/sim';
import { RULES, landHalf } from '../game/sim';
import { itemLateral, itemS } from './Items';
import { LANE_W, lateralOfLane } from './trackPath';

/** The hop's own arc peak over the road, metres. */
export const HOP_PEAK = 0.8;
/** Belly clearance over an obstacle's top, metres. */
const HOP_MARGIN = 0.3;
/** Seal half length and half width (slide seal), metres. */
const SEAL_HALF = RULES.SEAL_HALF / 1000;
const SEAL_HALF_W = 0.65;
/** Ease in and out of the lift: the sim's landing margin, so the lift is down by the landing. */
const HOP_EASE = RULES.LAND_CLEAR / 1000;
/** Another seal on the ground: its height and half length. */
const SEAL_TOP = 0.85;

const TOP: Partial<Record<ItemKind, number>> = { snowball: 1.73, 'ice-block': 1.23, log: 0.91, icicle: 0.85, boulder: 2.05 };
/** Ice chunks: ObstacleItems draws variant id % 3 (boulder, shard, cluster) at ICE_CHUNK_SIZE 1.4 m. */
const CHUNK_TOP = [1.05, 1.95, 1.1] as const;
const topOf = (it: TrackItem): number | undefined => (it.kind === 'ice-chunk' ? CHUNK_TOP[it.id % 3] : TOP[it.kind]);

export interface HopObstacle {
  /** Route-virtual s of its middle, metres. */
  s: number;
  /** Half length along the track, metres. */
  half: number;
  /** Lateral span (static), metres; a rolling one uses its mover. */
  lo: number;
  hi: number;
  top: number;
  /** Mover index (rolling), or -1. */
  mover: number;
}

/** The hoppable ground obstacles of a track, by route-virtual s. */
export function hopObstacles(items: readonly TrackItem[], moverIndex: (id: number) => number): HopObstacle[] {
  const out: HopObstacle[] = [];
  for (const it of items) {
    const top = topOf(it);
    if (top === undefined) continue;
    const mover = it.roll !== undefined ? moverIndex(it.id) : -1;
    const lats = it.lanes.map((l) => lateralOfLane(l));
    const c = itemLateral(it);
    out.push({
      s: itemS(it),
      half: landHalf(it) / 1000,
      lo: mover >= 0 ? c : Math.min(...lats) - LANE_W / 2,
      hi: mover >= 0 ? c : Math.max(...lats) + LANE_W / 2,
      top,
      mover,
    });
  }
  return out.sort((a, b) => a.s - b.s);
}

/** 1 within `flat` of the middle, easing to 0 over HOP_EASE beyond it. */
function plateau(d: number, flat: number): number {
  const k = 1 - Math.min(1, Math.max(0, (Math.abs(d) - flat) / HOP_EASE));
  return k * k * (3 - 2 * k);
}

/** The belly height a hopping seal at (sM, lat) needs to clear the obstacles under it, metres (0: none). */
export function hopLift(obs: readonly HopObstacle[], sM: number, lat: number, moverLat: (i: number) => number): number {
  const reach = 2 + SEAL_HALF + HOP_EASE;
  let lo = 0, hi = obs.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (obs[m]!.s < sM - reach) lo = m + 1; else hi = m; }
  let h = 0;
  for (let i = lo; i < obs.length; i++) {
    const o = obs[i]!;
    if (o.s > sM + reach) break;
    let x0 = o.lo, x1 = o.hi;
    if (o.mover >= 0) { const c = moverLat(o.mover); x0 = c - o.half; x1 = c + o.half; }
    if (lat < x0 - SEAL_HALF_W || lat > x1 + SEAL_HALF_W) continue;
    const need = (o.top + HOP_MARGIN) * plateau(sM - o.s, o.half + SEAL_HALF);
    if (need > h) h = need;
  }
  return h;
}

/** The same for another seal on the ground at (s, lat). */
export function sealLift(sM: number, lat: number, s: number, l: number): number {
  if (Math.abs(lat - l) > 2 * SEAL_HALF_W) return 0;
  return (SEAL_TOP + HOP_MARGIN) * plateau(sM - s, 2 * SEAL_HALF);
}
