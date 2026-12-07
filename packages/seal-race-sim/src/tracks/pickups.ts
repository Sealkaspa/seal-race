/**
 * Builders for the per-seat pickups of a track: the
 * catch-up fish and the Kaspa coin lines. Track files list them by section
 * and metres (like their items); these helpers turn them into SeatPickup lists
 * with ids in (route, s) order.
 *
 * Placement rules (tested in test/pickups.test.ts):
 *  - never on an obstacle: no obstacle in the same lane within PICKUP_CLEAR
 *    (a rolling item counts in every lane it sweeps), on the same route;
 *  - never on a fish: no fish or snowball pickup in the same lane within 1.5 m;
 *  - catch-up fish: about RULES.CATCHUP_PCT % of the track's fish, tiers spread
 *    evenly along the track (CATCHUP_TIER_ORDER), so a low catch-up level still
 *    finds its few extra fish all along the course, not bunched in one place.
 */
import type { SeatPickup } from '../types.ts';

/** Coins in a line are this far apart, mm. */
export const COIN_STEP = 2500;

/**
 * Tier of the k-th catch-up fish along the track: 1, 4, 2, 5, 3, repeating.
 * Levels 1 and 2 then see every fifth and every 2.5th fish, evenly spaced.
 * Its length must equal RULES.CATCHUP_LEVELS (tested).
 */
export const CATCHUP_TIER_ORDER: readonly number[] = [1, 4, 2, 5, 3];

export interface PickupSpot {
  /** Along `route`, mm. */
  readonly s: number;
  readonly lane: number;
  /** Absent or 0 = the main track. */
  readonly route?: number;
}

function byRoute<T extends PickupSpot>(a: T, b: T): number {
  const ra = a.route ?? 0, rb = b.route ?? 0;
  return ra !== rb ? ra - rb : a.s !== b.s ? a.s - b.s : a.lane - b.lane;
}

/** Catch-up fish from their spots: ids in (route, s) order, tiers by CATCHUP_TIER_ORDER along the main track first. */
export function catchupFishList(spots: readonly PickupSpot[]): SeatPickup[] {
  return [...spots].sort(byRoute).map((p, id) => ({
    id,
    s: p.s,
    lane: p.lane,
    ...(p.route ? { route: p.route } : {}),
    tier: CATCHUP_TIER_ORDER[id % CATCHUP_TIER_ORDER.length] ?? 1,
  }));
}

export interface CoinLine {
  /** First coin, along `route`, mm. */
  readonly s: number;
  readonly count: number;
  /** One lane for the whole line, or one lane per coin. */
  readonly lanes: number | readonly number[];
  readonly route?: number;
  /** Over a ramp's landing: only an airborne seal takes them. */
  readonly air?: boolean;
}

/** Kaspa coins from their lines (COIN_STEP apart): ids in (route, s) order. */
export function coinList(lines: readonly CoinLine[]): SeatPickup[] {
  const spots: (PickupSpot & { air?: boolean })[] = [];
  for (const l of lines) {
    for (let k = 0; k < l.count; k++) {
      const lane = typeof l.lanes === 'number' ? l.lanes : (l.lanes[k] ?? l.lanes[l.lanes.length - 1] ?? 0);
      spots.push({ s: l.s + k * COIN_STEP, lane, ...(l.route ? { route: l.route } : {}), ...(l.air ? { air: true } : {}) });
    }
  }
  return spots.sort(byRoute).map((p, id) => ({ id, s: p.s, lane: p.lane, ...(p.route ? { route: p.route } : {}), ...(p.air ? { air: true } : {}) }));
}
