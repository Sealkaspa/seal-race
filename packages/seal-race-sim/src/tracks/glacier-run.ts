/**
 * Glacier Run: the fast, open, golden-sunrise track (~30 s for a good racer).
 *
 * Route (target times are for a good, clean racer):
 *   start      3 s with the 3-2-1   pods on a flat ledge, then the steep drop
 *   downhill   6 s                  long, steep straight beside the ice wall
 *   hairpin    4 s                  180 degree U-turn, outer wall steeply banked
 *   obstacles  5 s                  straight, slight downhill: blocks, a rolling
 *                                   snowball, mirror ice, logs, a ramp
 *   fish       4 s                  gentle S-curve by the frozen river: two
 *                                   consecutive 'fish' sections, opposite turns
 *   tunnel     4 s                  straight ice tube with a gentle curve
 *   finish     4 s                  last steep ramp, then the flat finish
 * Exact lengths and the measured times are in docs/GAME_DESIGN.md.
 *
 * Only `length` and `slope` of a section affect results; turnDeg, bankDeg,
 * drop, flatStart and flatEnd shape the 3-D spline the renderer builds.
 *
 * Layout rule: within any 6 m window the obstacles (a rolling snowball counts
 * in every lane it sweeps) never cover all five lanes, so there is always a
 * clear lane (tested in test/track.test.ts).
 */
import type { ItemKind, RollPath, SpawnSlot, TrackDef, TrackItem, TrackSection } from '../types.ts';
import { catchupFishList, coinList, type CoinLine } from './pickups.ts';

const M = 1000;

const sections: readonly TrackSection[] = [
  /* 0 */ { kind: 'start', length: 30 * M, slope: 600, turnDeg: 0, bankDeg: 0, drop: 4 * M, flatStart: 14 * M },
  /* 1 */ { kind: 'downhill', length: 140 * M, slope: 1900, turnDeg: -10, bankDeg: 4, drop: 36 * M },
  /* 2 */ { kind: 'hairpin', length: 92 * M, slope: 0, turnDeg: 180, bankDeg: 35, drop: 3 * M },
  /* 3 */ { kind: 'obstacles', length: 118 * M, slope: 600, turnDeg: 0, bankDeg: 0, drop: 6 * M },
  /* 4 */ { kind: 'fish', length: 47 * M, slope: 700, turnDeg: 25, bankDeg: 6, drop: 3 * M },
  /* 5 */ { kind: 'fish', length: 47 * M, slope: 700, turnDeg: -25, bankDeg: -6, drop: 3 * M },
  /* 6 */ { kind: 'tunnel', length: 92 * M, slope: 800, turnDeg: 15, bankDeg: 3, drop: 6 * M },
  /* 7 */ { kind: 'sbends', length: 135 * M, slope: 900, turnDeg: 45, bankDeg: 10, drop: 8 * M },
  /* 8 */ { kind: 'sbends', length: 135 * M, slope: 900, turnDeg: -50, bankDeg: -10, drop: 8 * M },
  /* 9 */ { kind: 'sbends', length: 135 * M, slope: 900, turnDeg: 45, bankDeg: 10, drop: 8 * M },
  /* 10 */ { kind: 'icefield', length: 220 * M, slope: 600, turnDeg: -15, bankDeg: 0, drop: 8 * M },
  /* 11 */ { kind: 'bonus', length: 170 * M, slope: 800, turnDeg: 30, bankDeg: 6, drop: 8 * M },
  /* 12 */ { kind: 'straight', length: 265 * M, slope: 1300, turnDeg: 0, bankDeg: 0, drop: 20 * M },
  /* 13 */ { kind: 'finish', length: 92 * M, slope: 1000, turnDeg: 0, bankDeg: 0, drop: 10 * M, flatEnd: 25 * M },
];

/** Start distance of section i, mm. */
function sectionStart(i: number): number {
  let a = 0;
  for (let k = 0; k < i; k++) a += sections[k]?.length ?? 0;
  return a;
}

/**
 * [kind, section index, metres into that section x10 (12.5 m = 125), lanes, roll?].
 * Kept in s order.
 */
type Placed = readonly [ItemKind, number, number, readonly number[], RollPath?];

/** The rolling snowball: across lanes 1..3 and back every 2 s. */
const ROLL: RollPath = { fromLane: 1, toLane: 3, period: 120, phase: 0 };
/** Ice field rollers: lanes 0..2 and 2..4, out of step with the first one. */
const ROLL_2: RollPath = { fromLane: 0, toLane: 2, period: 110, phase: 30 };
const ROLL_3: RollPath = { fromLane: 2, toLane: 4, period: 130, phase: 70 };

const placed: readonly Placed[] = [
  // Main downhill: a fish line down the middle, two lone hazards to wake you up.
  ['fish', 1, 200, [2]],
  ['fish', 1, 300, [2]],
  ['fish', 1, 400, [2]],
  ['snowball', 1, 600, [1]],
  ['snowball-pickup', 1, 700, [2]], // main line down the downhill
  ['fish', 1, 800, [0]],
  ['fish', 1, 900, [0]],
  ['ice-block', 1, 1100, [3]],
  // Hairpin: fish on the inside line (lane 0), a snowball on the outside.
  ['fish', 2, 150, [0]],
  ['fish', 2, 250, [0]],
  ['fish', 2, 350, [0]],
  ['snowball-pickup', 2, 450, [2]], // middle of the hairpin
  ['snowball', 2, 520, [4]],
  // Obstacle stretch: always at least one clear lane.
  ['ice-block', 3, 80, [1]],
  ['ice-block', 3, 80, [3]],
  ['snowball', 3, 200, [1, 2, 3], ROLL],
  ['mirror-ice', 3, 300, [0]],
  ['log', 3, 380, [3, 4]],
  ['snowball-pickup', 3, 430, [4]], // risky: right behind the log, in its wall-side lane
  ['ice-block', 3, 470, [0]],
  ['mega-ramp', 3, 560, [2, 3]], // mega ramps only: over the obstacle field
  ['ice-block', 3, 610, [2]],
  ['fish', 3, 680, [2]],
  ['snowball', 3, 710, [3]],
  ['snowball', 3, 710, [4]],
  ['log', 3, 800, [0, 1]],
  ['ice-block', 3, 870, [4]],
  ['mirror-ice', 3, 940, [3]],
  ['snowball', 3, 1020, [3]],
  ['ice-block', 3, 1070, [0]],
  ['ice-block', 3, 1070, [1]],
  // Fish by the river, first bend: an arc left to right.
  ['fish', 4, 50, [0]],
  ['fish', 4, 150, [2]],
  ['fish', 4, 250, [4]],
  ['snowball', 4, 320, [2]],
  ['fish', 4, 400, [4]],
  // Second bend: back across, teal fish off the line.
  ['fish', 5, 0, [3]],
  ['teal-fish', 5, 50, [0]],
  ['fish', 5, 50, [2]],
  ['fish', 5, 150, [0]],
  ['snowball', 5, 190, [4]],
  ['fish', 5, 250, [1]],
  ['fish', 5, 350, [3]],
  ['teal-fish', 5, 400, [4]],
  ['fish', 5, 400, [2]],
  // Ice tunnel.
  ['fish', 6, 150, [2]],
  ['fish', 6, 350, [2]],
  ['snowball-pickup', 6, 450, [2]], // tunnel, main line
  ['ice-block', 6, 500, [1]],
  ['ice-block', 6, 620, [3]],
  ['snowball', 6, 760, [0]],
  // Wide S-bends through the glacier cliffs (calm, fast, scenic): a short
  // fish line on the inside of each bend, one lone hazard per bend.
  ['fish', 7, 300, [4]],
  ['fish', 7, 400, [4]],
  ['fish', 7, 500, [4]],
  ['snowball', 7, 800, [1]],
  ['fish', 8, 250, [0]],
  ['fish', 8, 350, [0]],
  ['fish', 8, 450, [0]],
  ['snowball-pickup', 8, 600, [2]], // second S-bend, main line
  ['ice-block', 8, 800, [3]],
  ['fish', 9, 250, [4]],
  ['fish', 9, 350, [4]],
  ['fish', 9, 450, [4]],
  ['ice-chunk', 9, 850, [2]],
  // Ice field (obstacles 2): ice blocks, snowballs (one rolling) and ice
  // chunks, always one clear lane; two fish tucked in the gaps.
  ['ice-chunk', 10, 100, [0]],
  ['ice-chunk', 10, 100, [4]],
  ['ice-block', 10, 220, [2]],
  ['snowball', 10, 330, [0, 1, 2], ROLL_2],
  ['ice-chunk', 10, 450, [3]],
  ['ice-chunk', 10, 450, [4]],
  ['fish', 10, 540, [4]],
  ['ice-block', 10, 620, [1]],
  ['snowball', 10, 700, [3]],
  ['snowball-pickup', 10, 760, [3]], // between a snowball and an ice block in lane 3
  ['ice-chunk', 10, 800, [0]],
  ['ice-chunk', 10, 800, [2]],
  ['mirror-ice', 10, 900, [4]],
  ['ice-block', 10, 1000, [3]],
  ['snowball', 10, 1100, [1]],
  ['fish', 10, 1180, [2]],
  ['ice-chunk', 10, 1250, [2]],
  ['ice-chunk', 10, 1250, [3]],
  ['ice-block', 10, 1380, [0]],
  ['snowball', 10, 1480, [2, 3, 4], ROLL_3],
  ['ice-chunk', 10, 1600, [1]],
  ['ice-block', 10, 1720, [4]],
  ['ice-chunk', 10, 1850, [0]],
  ['ice-chunk', 10, 1850, [3]],
  // Bonus line: the inner lanes 0-1 run along the cliff edge with a dense
  // fish line and ice chunks to thread (risky); the outer lanes 3-4 are clear
  // and fishless (safe). The teal fish closes the inner line.
  ['fish', 11, 100, [0]],
  ['fish', 11, 180, [0]],
  ['fish', 11, 260, [1]],
  ['ice-chunk', 11, 330, [0]],
  ['fish', 11, 380, [1]],
  ['fish', 11, 460, [0]],
  ['ice-chunk', 11, 560, [1]],
  ['fish', 11, 620, [0]],
  ['fish', 11, 700, [1]],
  ['fish', 11, 780, [1]],
  ['ice-chunk', 11, 860, [0]],
  ['fish', 11, 920, [1]],
  ['fish', 11, 1000, [0]],
  ['ice-chunk', 11, 1100, [1]],
  ['fish', 11, 1160, [0]],
  ['snowball-pickup', 11, 1220, [0]], // on the risky inner bonus line
  ['ice-chunk', 11, 1260, [0]],
  ['fish', 11, 1320, [1]],
  ['teal-fish', 11, 1500, [0]],
  // Final straight: open, fast, nothing to hit; a few fish down the middle.
  ['fish', 12, 400, [2]],
  ['snowball-pickup', 12, 800, [1]], // final straight, for a last throw
  ['fish', 12, 1000, [2]],
  ['fish', 12, 1900, [2]], // after the mega ramp's landing
  // Final drop.
  ['fish', 13, 250, [2]],
  ['fish', 13, 350, [2]],
  // Ramps and dash panels (more air, more speed lines). A trick off any ramp pays a burst on landing.
  ['mega-ramp', 7, 1160, [2, 3]], // S-bends: at the end of the apex coin line
  ['mega-ramp', 11, 700, [3, 4]], // the bonus view: a big jump out over the valley
  ['mega-ramp', 12, 1500, [2, 3]], // final straight: the mega ramp, trick combos over two lanes
  ['dash', 1, 1200, [2]], // downhill, past the ice block
  ['dash', 6, 850, [2]], // out of the ice tunnel
  ['dash', 8, 1100, [1]],
  ['dash', 9, 1100, [4]], // S-bends: the wide line
  ['dash', 12, 700, [3]], // after the outside coin line
  ['dash', 12, 2250, [1]],
  ['dash', 13, 600, [3]], // into the finish
];

const items: readonly TrackItem[] = [...placed].sort((a, b) => sectionStart(a[1]) + a[2] * 100 - (sectionStart(b[1]) + b[2] * 100)).map(([kind, sec, m10, lanes, roll], id) => {
  const base = { id, kind, s: sectionStart(sec) + m10 * 100, lanes };
  return roll === undefined ? base : { ...base, roll };
});

/**
 * Catch-up fish: 13 extra gold fish (25 % of the 52 fish),
 * there only for seals well behind the leader (RULES.CATCHUP_*). Mostly on the
 * calm or safe lines (the safe outer lanes of the bonus line, the straights),
 * in lanes free of the regular fish. [section, metres x10, lane].
 */
const catchupPlaced: readonly (readonly [number, number, number])[] = [
  [1, 500, 2],
  [2, 450, 0],
  [3, 1000, 4],
  [4, 330, 4],
  [5, 300, 2],
  [6, 250, 2],
  [7, 600, 4],
  [8, 550, 0],
  [9, 550, 4],
  [10, 1180, 0],
  [10, 1600, 3],
  [11, 600, 3],
  [12, 1300, 2],
];

/**
 * Kaspa coins: lines of coins 2.5 m apart on good racing
 * lines, some on risky ones (threading the obstacle stretch, the ice field),
 * three in the air over the ramp's landing. [section, metres x10 of the first
 * coin, coins, lane (or one lane per coin), air?].
 */
const coinPlaced: readonly (readonly [number, number, number, number | readonly number[], boolean?])[] = [
  [1, 1000, 5, 1], // downhill, the line left of the ice block
  [2, 600, 4, 1], // hairpin exit, just off the inside line
  [3, 470, 4, 4], // obstacle stretch: the wall lane between the log and the next block (risky)
  [4, 75, 4, [1, 1, 3, 3]], // river bend: between the fish of the arc
  [6, 550, 4, 2], // tunnel: through the gap between the two ice blocks
  [7, 980, 3, 2], // S-bends: the apex line, ending before the mega ramp's run-up
  [8, 1000, 5, 1],
  [9, 1000, 5, 3],
  [10, 520, 3, 3], // ice field: right behind the ice chunks (risky)
  [10, 1650, 4, 2],
  [11, 1380, 4, 1], // bonus line, inner (risky)
  [12, 500, 5, 3], // final straight, the outside line
  [12, 2000, 5, 1],
  [13, 450, 5, 2], // final drop
];

const catchupFish = catchupFishList(catchupPlaced.map(([sec, m10, lane]) => ({ s: sectionStart(sec) + m10 * 100, lane })));
const coins = coinList(
  coinPlaced.map(([sec, m10, count, lanes, air]): CoinLine => ({ s: sectionStart(sec) + m10 * 100, count, lanes, ...(air ? { air } : {}) })),
);

/**
 * Ten pods (SEATS): two rows of five, one pod per lane,
 * the front row 7 m down the ledge and the back row 4 m behind it. (The
 * builder still supports two pods sharing a lane: the right one would sit
 * 1.5 m further back so the two seals never overlap.)
 */
const POD_LANES = [0, 1, 2, 3, 4] as const;
const ROW_S = [7 * M, 3 * M] as const;

function buildSpawnSlots(): SpawnSlot[] {
  const out: SpawnSlot[] = [];
  for (let row = 0; row < ROW_S.length; row++) {
    for (let pod = 0; pod < POD_LANES.length; pod++) {
      const lane = POD_LANES[pod] ?? 0;
      const second = pod > 0 && POD_LANES[pod - 1] === lane;
      out.push({ lane, s: (ROW_S[row] ?? 0) - (second ? 1500 : 0), row, pod });
    }
  }
  return out;
}

export const glacierRun: TrackDef = {
  id: 'glacier-run',
  name: 'Glacier Run',
  sections,
  items,
  length: sections.reduce((sum, sec) => sum + sec.length, 0),
  spawnSlots: buildSpawnSlots(),
  runout: 25 * M,
  catchupFish,
  coins,
};
