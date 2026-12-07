/**
 * Race length check: runs the deterministic sim with the 'skilled', 'average'
 * and 'slow' driver profiles on each track and prints finish times (median,
 * p10, p90 over many seeds), boosts used, fish, bumps and hits, the time a
 * profile reaches each section, and the all-bot field.
 *
 *   pnpm -C packages/seal-race-sim race-length            (40 seeds per profile)
 *   pnpm -C packages/seal-race-sim race-length 100        (more seeds)
 *   pnpm -C packages/seal-race-sim race-length 40 ice-canyon
 *
 * Each profile drives seat 0 in a full field (SEATS seals, the rest seat bots),
 * so it meets traffic and bumps as in a real race. 'skilled solo' is the same
 * driver alone on the track. Targets: average 88-95 s,
 * skilled no faster than about 78 s, slow under about 110 s; a skilled racer
 * boosts about 4-6 times.
 *
 * This is a tool, not the referee: it may use floats for its statistics.
 */
import {
  COUNTDOWN_TICKS,
  SEATS,
  TICK_HZ,
  botInputs,
  createRace,
  profileInputs,
  sealMainS,
  step,
  tracks,
  type DriverProfile,
  type InputEvent,
  type TrackDef,
} from '../src/index.ts';

const seeds = Number(process.argv[2] ?? 40);
const only = process.argv[3];
const secs = (finishTick: number): number => (finishTick + 1 - COUNTDOWN_TICKS) / TICK_HZ;

function q(a: readonly number[], p: number): number {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))] ?? NaN;
}
const f1 = (x: number): string => x.toFixed(1);
const avg = (a: readonly number[]): number => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);

/** Main-track start of each section after the first, mm. */
function sectionStarts(track: TrackDef): number[] {
  const out: number[] = [];
  let a = 0;
  for (const sec of track.sections) {
    out.push(a);
    a += sec.length;
  }
  return out;
}

interface Run {
  t: number;
  boosts: number;
  fish: number;
  bumped: number;
  hits: number;
  dives: number;
  /** Seal Train: links made, seconds linked, slingshots. */
  links: number;
  linkedS: number;
  slings: number;
  /** Longest single link this race, s. */
  maxLinkS: number;
  /** Interaction pack counts for seat 0: [knocks, knocked, drops grabbed, pickups, throws, snow hits, snow-hit, revenges, streak rewards, thanks, marked (0/1: was bumped, so had a revenge chance)]. */
  pack: number[];
  /** Race time when seat 0 reached each section start. */
  reach: number[];
}

function run(track: TrackDef, seed: number, profile: DriverProfile, solo: boolean): Run {
  const seats = solo ? 1 : SEATS;
  const st = createRace({ track, seats, seed });
  const starts = sectionStarts(track);
  const reach = starts.map(() => NaN);
  let boosts = 0;
  let bumped = 0;
  let hits = 0;
  let dives = 0;
  let links = 0;
  let linkedTicks = 0;
  let slings = 0;
  let maxLink = 0;
  const pack = Array.from({ length: 11 }, () => 0);
  while (st.phase !== 'finished') {
    const ins: InputEvent[] = [...profileInputs(st, 0, profile)];
    for (let s = 1; s < seats; s++) ins.push(...botInputs(st, s));
    step(st, ins);
    for (const e of st.events) {
      if (e.type === 'boost' && e.seat === 0) boosts++;
      else if (e.type === 'bump' && e.target === 0) bumped++;
      else if (e.type === 'hit' && e.seat === 0) hits++;
      else if (e.type === 'dive' && e.seat === 0) dives++;
      else if (e.type === 'train-link' && e.seat === 0) links++;
      else if (e.type === 'train-slingshot' && e.seat === 0) slings++;
      else if (e.type === 'bump-knock' && e.by === 0) pack[0]! += 1;
      else if (e.type === 'bump-knock' && e.target === 0) pack[1]! += 1;
      else if (e.type === 'drop-claim' && e.seat === 0) pack[2]! += 1;
      else if (e.type === 'pickup' && e.seat === 0) pack[3]! += 1;
      else if (e.type === 'throw' && e.seat === 0) pack[4]! += 1;
      else if (e.type === 'snow-hit' && e.seat === 0) pack[5]! += 1;
      else if (e.type === 'snow-hit' && e.target === 0) pack[6]! += 1;
      else if (e.type === 'revenge' && e.seat === 0) pack[7]! += 1;
      else if (e.type === 'train-streak' && e.seat === 0) pack[8]! += 1;
      else if (e.type === 'train-thanks' && e.seat === 0) pack[9]! += 1;
      if (e.type === 'bump' && e.target === 0) pack[10] = 1; // marked at least once this race (a revenge chance)
    }
    const me = st.seals[0];
    if (me !== undefined && me.trainWith >= 0) linkedTicks++;
    if (me !== undefined && me.trainTicks > maxLink) maxLink = me.trainTicks;
    if (me !== undefined) {
      const m = sealMainS(track, me);
      for (let k = 0; k < starts.length; k++) if (st.phase !== 'countdown' && Number.isNaN(reach[k]) && m >= (starts[k] ?? 0)) reach[k] = (st.tick - COUNTDOWN_TICKS) / TICK_HZ;
    }
  }
  const me = st.seals[0];
  return { t: secs(me?.finishTick ?? -1), boosts, fish: me?.fish ?? 0, bumped, hits, dives, links, linkedS: linkedTicks / TICK_HZ, slings, maxLinkS: maxLink / TICK_HZ, pack, reach };
}

for (const track of Object.values(tracks)) {
  if (only !== undefined && track.id !== only) continue;
  console.log(`\n== ${track.name} (${track.id}): ${f1(track.length / 1000)} m, ${track.sections.length} sections, ${seeds} seeds`);
  const rows: [string, DriverProfile, boolean][] = [
    ['skilled solo', 'skilled', true],
    ['skilled', 'skilled', false],
    ['average', 'average', false],
    ['slow', 'slow', false],
  ];
  const reachBy: Record<string, number[][]> = {};
  for (const [label, profile, solo] of rows) {
    const runs: Run[] = [];
    for (let seed = 1; seed <= seeds; seed++) runs.push(run(track, seed, profile, solo));
    const t = runs.map((r) => r.t);
    console.log(
      `${label.padEnd(13)} median ${f1(q(t, 0.5))} s  p10 ${f1(q(t, 0.1))}  p90 ${f1(q(t, 0.9))}  max ${f1(q(t, 1))}` +
        ` | boosts ${f1(avg(runs.map((r) => r.boosts)))}  fish ${f1(avg(runs.map((r) => r.fish)))}` +
        `  bumped ${f1(avg(runs.map((r) => r.bumped)))}  hits ${f1(avg(runs.map((r) => r.hits)))}  dives ${f1(avg(runs.map((r) => r.dives)))}` +
        ` | train links ${f1(avg(runs.map((r) => r.links)))}  linked ${f1(avg(runs.map((r) => r.linkedS)))} s  slingshots ${f1(avg(runs.map((r) => r.slings)))}  longest link ${f1(q(runs.map((r) => r.maxLinkS), 1))} s (median ${f1(q(runs.map((r) => r.maxLinkS), 0.5))})` +
        `\n              pack: ${['knocks', 'knocked', 'drops', 'pickups', 'throws', 'snow-hits', 'snow-hit', 'revenges', 'streaks', 'thanks', 'marked'].map((k, i) => `${k} ${f1(avg(runs.map((r) => r.pack[i] ?? 0)))}`).join('  ')}`,
    );
    reachBy[label] = runs.map((r) => r.reach);
  }
  // Pacing: median race time at which each profile reaches each section.
  console.log('section         start m   skilled  average  slow');
  const starts = sectionStarts(track);
  track.sections.forEach((sec, k) => {
    const col = (label: string): string => f1(q((reachBy[label] ?? []).map((r) => r[k] ?? NaN).filter((x) => !Number.isNaN(x)), 0.5)).padStart(7);
    console.log(`${String(k).padStart(2)} ${sec.kind.padEnd(11)} ${f1((starts[k] ?? 0) / 1000).padStart(8)}  ${col('skilled')}  ${col('average')}  ${col('slow')}`);
  });
  // The all-bot field.
  const win: number[] = [];
  const spread: number[] = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const st = createRace({ track, seats: SEATS, seed: seed + 1000 });
    while (st.phase !== 'finished') {
      const ins: InputEvent[] = [];
      for (let s = 0; s < SEATS; s++) ins.push(...botInputs(st, s));
      step(st, ins);
    }
    const ts = st.seals.map((x) => secs(x.finishTick < 0 ? st.tick : x.finishTick)).sort((a, b) => a - b);
    win.push(ts[0] ?? NaN);
    spread.push((ts[ts.length - 1] ?? NaN) - (ts[0] ?? NaN));
  }
  console.log(`all-bot field  winner median ${f1(q(win, 0.5))} s (p10 ${f1(q(win, 0.1))}, p90 ${f1(q(win, 0.9))}); first-to-last spread median ${f1(q(spread, 0.5))} s`);
}
