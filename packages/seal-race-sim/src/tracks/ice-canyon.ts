/**
 * Ice Canyon: the technical, cold-blue, enclosed track (~30 s for a good racer).
 *
 * Route (section order; target times are for a
 * clean expert who dives):
 *   start       3 s with the 3-2-1   10 pods on a ledge, arch, then the drop in
 *   canyon      5 s                  narrow slot canyon, 5 lanes: two sections,
 *                                    a gentle dip then a gentle rise, slight curves
 *   zigzag      5 s                  three tight switchbacks: three consecutive
 *                                    'zigzag' sections with alternating turnDeg
 *   obstacles   5 s                  icicle chamber: fallen icicles, an ice-block
 *                                    slalom, a boulder, one mirror-ice patch
 *   lake        4 s                  frozen lake, solid snow surface, two dive
 *                                    holes (lane 1 and lane 3) into tunnels under
 *                                    the ice that come up at the end of the lake
 *   fish        4 s                  fish on the lake: two golden arcs weaving
 *                                    across the lanes, the teal fish at the far
 *                                    edge of lane 4
 *   waterfall   (main: a bend)       the main track bends round the frozen
 *                                    waterfall; lanes 3-4 at the split are taken
 *                                    behind it onto the narrow 2-lane shortcut
 *   finish      4 s                  finish cavern: 5 lanes through the arch,
 *                                    then a long slow-down run-out
 * Exact lengths and measured times are in docs/GAME_DESIGN.md.
 *
 * Only `length` and `slope` of a section (and a branch's length, anchors,
 * lanes and slope) affect results; turnDeg, bankDeg, drop, flatStart,
 * flatEnd, side, depth and laneOffset are presentation.
 *
 * Layout rule (as Glacier Run): within any 6 m window of any route the
 * obstacles never cover every lane of that route (tested).
 */
import type { ItemKind, SpawnSlot, TrackBranch, TrackDef, TrackItem, TrackSection } from '../types.ts';
import { catchupFishList, coinList, type CoinLine } from './pickups.ts';

const M = 1000;

const sections: readonly TrackSection[] = [
  /* 0 */ { kind: 'start', length: 30 * M, slope: 600, turnDeg: 0, bankDeg: 0, drop: 4 * M, flatStart: 14 * M },
  /* 1 */ { kind: 'canyon', length: 58 * M, slope: 1300, turnDeg: 10, bankDeg: 2, drop: 6 * M },
  /* 2 */ { kind: 'canyon', length: 56 * M, slope: 700, turnDeg: -12, bankDeg: -2, drop: -1 * M },
  /* 3 */ { kind: 'canyon', length: 60 * M, slope: 1000, turnDeg: 14, bankDeg: 3, drop: 5 * M },
  /* 4 */ { kind: 'zigzag', length: 40 * M, slope: 300, turnDeg: 150, bankDeg: 28, drop: 2 * M },
  /* 5 */ { kind: 'zigzag', length: 40 * M, slope: 300, turnDeg: -150, bankDeg: -28, drop: 2 * M },
  /* 6 */ { kind: 'zigzag', length: 40 * M, slope: 300, turnDeg: 150, bankDeg: 28, drop: 2 * M },
  /* 7 */ { kind: 'zigzag', length: 40 * M, slope: 300, turnDeg: -150, bankDeg: -28, drop: 2 * M },
  /* 8 */ { kind: 'zigzag', length: 40 * M, slope: 300, turnDeg: 150, bankDeg: 28, drop: 2 * M },
  /* 9 */ { kind: 'zigzag', length: 40 * M, slope: 300, turnDeg: -150, bankDeg: -28, drop: 2 * M },
  /* 10 */ { kind: 'obstacles', length: 115 * M, slope: 700, turnDeg: 0, bankDeg: 0, drop: 5 * M },
  /* 11 */ { kind: 'lake', length: 230 * M, slope: 400, turnDeg: 35, bankDeg: 0, drop: 0 },
  /* 12 */ { kind: 'waterfall', length: 60 * M, slope: 300, turnDeg: -70, bankDeg: -10, drop: 1 * M },
  /* 13 */ { kind: 'fish', length: 100 * M, slope: 400, turnDeg: -20, bankDeg: 0, drop: 0 },
  /* 14 */ { kind: 'fish', length: 100 * M, slope: 400, turnDeg: 25, bankDeg: 0, drop: 0 },
  /* 15 */ { kind: 'pillars', length: 155 * M, slope: 600, turnDeg: -20, bankDeg: -3, drop: 4 * M },
  /* 16 */ { kind: 'pillars', length: 155 * M, slope: 600, turnDeg: 25, bankDeg: 3, drop: 4 * M },
  /* 17 */ { kind: 'straight', length: 215 * M, slope: 1300, turnDeg: 0, bankDeg: 0, drop: 14 * M },
  /* 18 */ { kind: 'finish', length: 93 * M, slope: 900, turnDeg: 0, bankDeg: 0, drop: 6 * M, flatEnd: 30 * M },
];

/** Start distance of section i, mm. */
function sectionStart(i: number): number {
  let a = 0;
  for (let k = 0; k < i; k++) a += sections[k]?.length ?? 0;
  return a;
}

const LAKE = sectionStart(11);
const LAKE_END = sectionStart(12);
/** The tubes come up 25 m before the end of the lake, so there is room to line up for the waterfall shortcut. */
const SURFACE = LAKE_END - 25 * M;
const FALL = sectionStart(12);
const FALL_END = sectionStart(13);

/**
 * Branch routes. Ids are 1-based and equal index + 1.
 *  1, 2: dive tunnels from the two holes on the lake, a long underwater tube
 *        under the ice (about 8-10 s inside), up 25 m before the end of the
 *        lake. A clean dive saves about 1.5-2 s.
 *  3:    the waterfall shortcut behind the frozen waterfall, 2 lanes (3-4),
 *        shorter than the main bend but with an icicle and an ice block in it.
 */
const branches: readonly TrackBranch[] = [
  { id: 1, kind: 'dive', fromS: LAKE + 10 * M, toS: SURFACE, length: 160 * M, lanes: [1], slope: 400, side: 0, depth: 6 * M },
  { id: 2, kind: 'dive', fromS: LAKE + 40 * M, toS: SURFACE, length: 130 * M, lanes: [3], slope: 400, side: 0, depth: 6 * M },
  { id: 3, kind: 'waterfall', fromS: FALL, toS: FALL_END, length: 48 * M, lanes: [3, 4], slope: 400, side: 1, depth: 0 },
];

/** Main-track item: [kind, section index, metres into it x10, lanes, laneOffset?]. In s order. */
type Placed = readonly [ItemKind, number, number, readonly number[], number?];

/** Pillar rows for the second passage: two patterns that alternate, so you weave. */
function pillarRows(sec: number, from: number, to: number, step: number): Placed[] {
  const out: Placed[] = [];
  let k = 0;
  for (let m10 = from; m10 <= to; m10 += step) {
    const lanes = k % 2 === 0 ? [1, 3] : [0, 2, 4];
    for (const l of lanes) out.push(['pillar', sec, m10, [l]]);
    k++;
  }
  return out;
}

const placed: readonly Placed[] = [
  // Slot canyon: a fish line down the middle, two lone icicles to wake you up.
  ['fish', 1, 150, [2]],
  ['fish', 1, 250, [2]],
  ['fish', 1, 350, [2]],
  ['icicle', 1, 480, [1]],
  ['fish', 2, 100, [3]],
  ['fish', 2, 200, [3]],
  ['snowball-pickup', 2, 300, [2]], // narrow passage, main line
  ['icicle', 2, 330, [3]],
  ['fish', 2, 420, [1]],
  // Third narrow stretch, a drop: fish hug the wall, one icicle.
  ['fish', 3, 150, [0]],
  ['fish', 3, 230, [0]],
  ['icicle', 3, 380, [2]],
  ['fish', 3, 480, [4]],
  // Zigzag: fish on the inside line of each switchback, a snowball on the outside.
  ['fish', 4, 120, [4]],
  ['fish', 4, 220, [4]],
  ['snowball', 4, 300, [0]],
  ['fish', 5, 120, [0]],
  ['fish', 5, 220, [0]],
  ['snowball', 5, 300, [4]],
  ['fish', 6, 120, [4]],
  ['fish', 6, 220, [4]],
  ['icicle', 6, 300, [1]],
  ['snowball-pickup', 6, 345, [1]], // on the outside of a switchback, just past an icicle
  ['fish', 7, 120, [0]],
  ['fish', 7, 220, [0]],
  ['snowball', 7, 300, [3]],
  ['fish', 8, 120, [4]],
  ['fish', 8, 220, [4]],
  ['icicle', 8, 300, [0]],
  ['fish', 9, 120, [0]],
  ['fish', 9, 220, [0]],
  ['fish', 9, 320, [0]],
  // Icicle chamber: always at least one clear lane.
  ['icicle', 10, 100, [1]],
  ['icicle', 10, 100, [3]],
  ['ice-block', 10, 220, [2]],
  ['ice-block', 10, 320, [1]],
  ['ice-block', 10, 420, [3]],
  ['boulder', 10, 520, [3, 4]],
  ['fish', 10, 560, [1]],
  ['mirror-ice', 10, 620, [2]],
  ['snowball-pickup', 10, 650, [0]], // icicle chamber, wall lane
  ['icicle', 10, 700, [3]], // beside the mega ramp's landing, not in it (in lane 2 no fast seal could dodge it)
  ['icicle', 10, 800, [0]],
  ['icicle', 10, 800, [4]],
  ['ice-block', 10, 920, [1]],
  ['ice-block', 10, 920, [3]],
  ['icicle', 10, 1030, [2]],
  // Frozen lake: the holes are branches 1 (lane 1, 10 m) and 2 (lane 3, 40 m).
  // Fish on the surface for those who stay up, and two cracks to steer round.
  ['fish', 11, 600, [2]],
  ['fish', 11, 700, [2]],
  ['fish', 11, 800, [2]],
  ['mirror-ice', 11, 1000, [1]],
  ['fish', 11, 1200, [3]],
  ['fish', 11, 1300, [4]],
  ['fish', 11, 1400, [3]],
  ['snowball-pickup', 11, 1500, [4]], // far edge of the lake, out of the dive lines
  ['mirror-ice', 11, 1600, [3]],
  ['fish', 11, 1800, [2]],
  ['fish', 11, 1900, [1]],
  ['fish', 11, 2000, [2]],
  // Main bend round the waterfall.
  ['fish', 12, 200, [1]],
  ['fish', 12, 300, [1]],
  ['fish', 12, 400, [1]],
  // Fish on the lake: arc A sweeps lanes 0 -> 4 -> 2, arc B 4 -> 0 -> 2,
  // crossing each other; the teal fish sits at the far edge of lane 4.
  ['fish', 13, 50, [0]],
  ['fish', 13, 90, [4]],
  ['fish', 13, 130, [1]],
  ['fish', 13, 170, [3]],
  ['fish', 13, 210, [2]],
  ['fish', 13, 290, [3]],
  ['fish', 13, 290, [1]],
  ['fish', 13, 370, [4]],
  ['fish', 13, 370, [0]],
  ['snowball-pickup', 13, 410, [2]], // fish lake, middle
  ['fish', 13, 450, [3]],
  ['fish', 13, 450, [1]],
  ['fish', 13, 530, [2]],
  ['teal-fish', 13, 650, [4], 350],
  ['fish', 13, 650, [1]],
  ['fish', 13, 720, [2]],
  // Second half of the fish lake: a calm wide line, fish in pairs.
  ['fish', 14, 150, [1]],
  ['fish', 14, 150, [3]],
  ['fish', 14, 350, [0]],
  ['fish', 14, 350, [4]],
  ['fish', 14, 550, [2]],
  ['fish', 14, 750, [1]],
  ['fish', 14, 750, [3]],
  // Second canyon passage: rows of ice pillars to weave between (two
  // alternating patterns); fish sit in the gaps right behind a row (risky).
  ...pillarRows(15, 150, 1250, 220),
  ['fish', 15, 260, [2]],
  ['fish', 15, 480, [1]],
  ['snowball-pickup', 15, 480, [3]], // between two pillar rows: weave in and out
  ['fish', 15, 700, [4]],
  ['fish', 15, 920, [3]],
  ['fish', 15, 1140, [0]],
  ...pillarRows(16, 200, 1100, 300),
  ['fish', 16, 320, [2]],
  ['fish', 16, 620, [3]],
  ['fish', 16, 920, [2]],
  // Open exit: the final sprint, nothing to hit.
  ['fish', 17, 400, [2]],
  ['snowball-pickup', 17, 650, [1]], // the sprint out of the passage
  ['fish', 17, 900, [2]],
  ['fish', 17, 1400, [2]],
  // Finish cavern.
  ['fish', 18, 200, [2]],
  ['fish', 18, 300, [2]],
  // Ramps and dash panels. A trick off any ramp pays a burst on landing.
  ['mega-ramp', 3, 250, [3, 4]], // slot canyon (mega ramps only)
  ['mega-ramp', 10, 470, [1, 2]], // icicle chamber: over the gap
  ['mega-ramp', 17, 1100, [1, 2]], // the sprint: the mega ramp, trick combos over two lanes
  ['dash', 2, 500, [2]],
  ['dash', 11, 600, [4]], // the lake, outside the dive lines
  ['dash', 15, 1000, [2]], // the pillar hall
  ['dash', 16, 450, [1]],
  ['dash', 17, 400, [3]],
  ['dash', 17, 1700, [2]],
  ['dash', 18, 500, [1]], // into the finish
];

/** Branch item: [kind, route, metres along the route x10, lanes]. In s order per route. */
type BranchPlaced = readonly [ItemKind, number, number, readonly number[]];

const branchPlaced: readonly BranchPlaced[] = [
  // The long tube from the lane-1 hole: fish in the bubbles (one lane, so nothing to hit).
  ['fish', 1, 150, [1]],
  ['fish', 1, 400, [1]],
  ['fish', 1, 700, [1]],
  ['fish', 1, 1000, [1]],
  ['fish', 1, 1300, [1]],
  ['fish', 1, 1500, [1]],
  // The tube from the lane-3 hole.
  ['fish', 2, 120, [3]],
  ['fish', 2, 450, [3]],
  ['fish', 2, 800, [3]],
  ['fish', 2, 1150, [3]],
  // Behind the waterfall: a fallen icicle, then an ice block in the other lane.
  ['icicle', 3, 120, [4]],
  ['fish', 3, 180, [3]],
  ['ice-block', 3, 280, [3]],
  ['fish', 3, 380, [4]],
];

const items: readonly TrackItem[] = [
  ...[...placed].sort((a, b) => sectionStart(a[1]) + a[2] * 100 - (sectionStart(b[1]) + b[2] * 100)).map(([kind, sec, m10, lanes, laneOffset]) => ({
    kind,
    s: sectionStart(sec) + m10 * 100,
    lanes,
    ...(laneOffset === undefined ? {} : { laneOffset }),
  })),
  ...branchPlaced.map(([kind, route, m10, lanes]) => ({ kind, s: m10 * 100, lanes, route })),
].map((item, id) => ({ id, ...item }));

/**
 * Catch-up fish: 18 extra gold fish (25 % of the 70 fish
 * on the main track; a seal never sees both tubes' fish),
 * there only for seals well behind the leader (RULES.CATCHUP_*), in lanes free
 * of the regular fish: off the zigzag's inside lines, the lake, the pillar
 * gaps, the sprint, one in the long tube. [route, section (main) or 0, metres
 * x10 (into the section, or along the branch), lane].
 */
const catchupPlaced: readonly (readonly [number, number, number, number])[] = [
  [0, 1, 450, 2],
  [0, 2, 300, 1],
  [0, 4, 170, 3],
  [0, 5, 170, 1],
  [0, 6, 170, 3],
  [0, 8, 170, 3],
  [0, 9, 270, 1],
  [0, 10, 620, 1],
  [0, 11, 300, 2],
  [0, 11, 1100, 2],
  [0, 11, 1700, 4],
  [0, 12, 500, 1],
  [0, 13, 600, 3],
  [0, 14, 450, 2],
  [0, 15, 920, 1],
  [0, 16, 650, 1],
  [0, 17, 1100, 2],
  [1, 0, 850, 1],
];

/**
 * Kaspa coins: lines of coins 2.5 m apart on good racing
 * lines, some on risky ones (the gap between the ice blocks, between the
 * pillar rows) and on the alternate routes (both tubes, the waterfall
 * shortcut). [route, section (main) or 0, metres x10 of the first coin, coins, lane].
 */
const coinPlaced: readonly (readonly [number, number, number, number, number])[] = [
  [0, 1, 50, 4, 2], // into the slot canyon, the line to the fish
  [0, 2, 340, 3, 1],
  [0, 3, 400, 4, 3],
  [0, 4, 350, 3, 2], // zigzag exits, the middle line
  [0, 6, 350, 3, 2],
  [0, 8, 350, 3, 2],
  [0, 10, 880, 4, 2], // icicle chamber: through the gap between the two ice blocks (risky)
  [0, 11, 150, 4, 2], // the lake, for those who stay up
  [0, 11, 1400, 4, 2],
  [0, 12, 100, 4, 1], // the main bend round the waterfall, into its fish line
  [0, 13, 580, 3, 3],
  [0, 14, 250, 4, 2],
  [0, 14, 850, 4, 2],
  [0, 15, 460, 3, 2], // between the pillar rows (risky)
  [0, 16, 650, 4, 2],
  [0, 17, 150, 5, 1], // the sprint
  [0, 17, 1000, 5, 3],
  [0, 17, 1800, 5, 2],
  [0, 18, 450, 4, 2],
  [1, 0, 500, 4, 1], // the long tube
  [2, 0, 600, 3, 3], // the short tube
  [3, 0, 50, 3, 3], // behind the waterfall
];

const catchupFish = catchupFishList(
  catchupPlaced.map(([route, sec, m10, lane]) => (route === 0 ? { s: sectionStart(sec) + m10 * 100, lane } : { s: m10 * 100, lane, route })),
);
const coins = coinList(
  coinPlaced.map(([route, sec, m10, count, lanes]): CoinLine => (route === 0 ? { s: sectionStart(sec) + m10 * 100, count, lanes } : { s: m10 * 100, count, lanes, route })),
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

export const iceCanyon: TrackDef = {
  id: 'ice-canyon',
  name: 'Ice Canyon',
  sections,
  items,
  length: sections.reduce((sum, sec) => sum + sec.length, 0),
  spawnSlots: buildSpawnSlots(),
  runout: 40 * M,
  branches,
  catchupFish,
  coins,
};
