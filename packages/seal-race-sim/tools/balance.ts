/**
 * Balance check for the catch-up fish and the Kaspa coins.
 *
 *   node --experimental-strip-types tools/balance.ts [seeds] [track] [off]
 *
 * For each track it runs `seeds` all-bot fields (SEATS seat bots, skill
 * 45..90 drawn per seed and seat) and prints:
 *  - the finish-time spread (first to last, and the standard deviation);
 *  - win rate and mean place by skill band (so skill should still win);
 *  - the rank correlation between skill and place (Spearman; -1 = the
 *    most skilled always first);
 *  - mean catch-up fish and coins per seal, by finishing place.
 * Then the profiles in a full field (seat 0 driven as 'skilled', 'average' or
 * 'slow'): median time, catch-up fish and coins.
 * And a sandbagging check: the expert driver holding back on purpose (no boost
 * and no fish for the first part of the race) against the same driver racing
 * flat out, to show staying back never pays.
 *
 * `RULE=value` (after the track) overrides a rule in this process, e.g.
 * CATCHUP_FULL_GAP=150000. `off` runs with the catch-up and the coin nudge switched off (the RULES
 * constants zeroed in this process only) for a same-code before/after.
 *
 * This is a tool, not the referee: it may use floats for its statistics.
 */
import {
  COUNTDOWN_TICKS,
  RULES,
  SEATS,
  TICK_HZ,
  botInputs,
  botSkill,
  createRace,
  expertInputs,
  profileInputs,
  step,
  tracks,
  type DriverProfile,
  type InputEvent,
  type RaceState,
  type SealState,
  type TrackDef,
} from '../src/index.ts';

const seeds = Number(process.argv[2] ?? 200);
const only = process.argv[3] && process.argv[3] !== 'all' ? process.argv[3] : undefined;
const off = process.argv[4] === 'off';
// RULES_KEY=value arguments override a rule in this process only (for trying values)
for (const arg of process.argv.slice(4)) {
  const m = /^([A-Z_]+)=(-?\d+)$/.exec(arg);
  if (m) (RULES as unknown as Record<string, number>)[m[1]!] = Number(m[2]);
}
if (off) {
  const r = RULES as unknown as Record<string, number>;
  if ('CATCHUP_LEVELS' in r) r.CATCHUP_LEVELS = 0;
  if ('COIN_ACCEL' in r) r.COIN_ACCEL = 0;
  if ('COIN_CAP_BONUS' in r) r.COIN_CAP_BONUS = 0;
}

const secs = (t: number): number => (t + 1 - COUNTDOWN_TICKS) / TICK_HZ;
const avg = (a: readonly number[]): number => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
const sd = (a: readonly number[]): number => {
  const m = avg(a);
  return Math.sqrt(avg(a.map((x) => (x - m) ** 2)));
};
function q(a: readonly number[], p: number): number {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))] ?? NaN;
}
const f1 = (x: number): string => x.toFixed(1);
const f2 = (x: number): string => x.toFixed(2);
/** Optional fields of the new rules (absent on the old code). */
const extra = (x: SealState, k: 'coins' | 'catchupFish'): number => ((x as unknown as Record<string, number>)[k] ?? 0);

function ranks(a: readonly number[]): number[] {
  const idx = a.map((v, i) => [v, i] as const).sort((x, y) => x[0] - y[0]);
  const r = new Array<number>(a.length);
  idx.forEach(([, i], k) => (r[i] = k));
  return r;
}
function spearman(x: readonly number[], y: readonly number[]): number {
  const rx = ranks(x), ry = ranks(y);
  const mx = avg(rx), my = avg(ry);
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < rx.length; i++) {
    num += (rx[i]! - mx) * (ry[i]! - my);
    dx += (rx[i]! - mx) ** 2;
    dy += (ry[i]! - my) ** 2;
  }
  return num / Math.sqrt(dx * dy);
}

function finishTime(st: RaceState, x: SealState): number {
  return secs(x.finishTick < 0 ? st.tick : x.finishTick);
}

function field(track: TrackDef): void {
  const spread: number[] = [];
  const sdev: number[] = [];
  const winner: number[] = [];
  const rho: number[] = [];
  const bands = [[45, 59], [60, 74], [75, 90]] as const;
  const bandWins = bands.map(() => 0), bandPlace = bands.map(() => [] as number[]), bandN = bands.map(() => 0);
  const byPlace = Array.from({ length: SEATS }, () => ({ catchup: [] as number[], coins: [] as number[], fish: [] as number[] }));
  for (let seed = 1; seed <= seeds; seed++) {
    const st = createRace({ track, seats: SEATS, seed: seed + 5000 });
    while (st.phase !== 'finished') {
      const ins: InputEvent[] = [];
      for (let s = 0; s < SEATS; s++) ins.push(...botInputs(st, s));
      step(st, ins);
    }
    const ts = st.seals.map((x) => finishTime(st, x));
    const sorted = [...ts].sort((a, b) => a - b);
    spread.push(sorted[sorted.length - 1]! - sorted[0]!);
    sdev.push(sd(ts));
    winner.push(sorted[0]!);
    const skills = st.seals.map((x) => botSkill(st.config.seed, x.seat));
    const places = st.seals.map((x) => st.order.indexOf(x.seat) + 1);
    rho.push(spearman(skills, places));
    st.seals.forEach((x, i) => {
      const sk = skills[i]!;
      const b = bands.findIndex(([lo, hi]) => sk >= lo && sk <= hi);
      bandN[b]! += 1;
      bandPlace[b]!.push(places[i]!);
      if (places[i] === 1) bandWins[b]! += 1;
      const p = byPlace[places[i]! - 1]!;
      p.catchup.push(extra(x, 'catchupFish'));
      p.coins.push(extra(x, 'coins'));
      p.fish.push(x.fish);
    });
  }
  console.log(`all-bot fields (${seeds}): winner median ${f1(q(winner, 0.5))} s | first-to-last spread median ${f2(q(spread, 0.5))} s, mean ${f2(avg(spread))} s, p90 ${f2(q(spread, 0.9))} | finish-time SD mean ${f2(avg(sdev))} s | skill-place Spearman mean ${f2(avg(rho))}`);
  bands.forEach(([lo, hi], b) => {
    const share = bandN[b]! / (seeds * SEATS);
    console.log(`  skill ${lo}-${hi}: ${(share * 100).toFixed(0)} % of seats, ${(bandWins[b]! / seeds * 100).toFixed(1)} % of wins (win per seat ${(bandWins[b]! / Math.max(1, bandN[b]!) * 100).toFixed(1)} %), mean place ${f2(avg(bandPlace[b]!))}`);
  });
  console.log(`  by place: ${byPlace.map((p, i) => `${i + 1}: fish ${f1(avg(p.fish))} cu ${f1(avg(p.catchup))} coins ${f1(avg(p.coins))}`).join(' | ')}`);
}

function profiles(track: TrackDef): void {
  for (const profile of ['skilled', 'average', 'slow'] as DriverProfile[]) {
    const t: number[] = [], cu: number[] = [], coins: number[] = [], fish: number[] = [];
    for (let seed = 1; seed <= Math.min(seeds, 80); seed++) {
      const st = createRace({ track, seats: SEATS, seed });
      while (st.phase !== 'finished') {
        const ins: InputEvent[] = [...profileInputs(st, 0, profile)];
        for (let s = 1; s < SEATS; s++) ins.push(...botInputs(st, s));
        step(st, ins);
      }
      const me = st.seals[0]!;
      t.push(finishTime(st, me));
      cu.push(extra(me, 'catchupFish'));
      coins.push(extra(me, 'coins'));
      fish.push(me.fish);
    }
    console.log(`  ${profile.padEnd(8)} median ${f1(q(t, 0.5))} s (p10 ${f1(q(t, 0.1))}, p90 ${f1(q(t, 0.9))}) | fish ${f1(avg(fish))} of which catch-up ${f1(avg(cu))} | coins ${f1(avg(coins))}`);
  }
}

/**
 * Sandbagging: the expert alone with nine bots, either racing flat out or
 * holding back (no boosts, no lane changes for fish) until `holdM` metres,
 * then racing flat out. Holding back must never come out ahead.
 */
function sandbag(track: TrackDef): void {
  for (const holdM of [0, 300, 600, 900]) {
    const t: number[] = [], cu: number[] = [], place: number[] = [];
    for (let seed = 1; seed <= Math.min(seeds, 60); seed++) {
      const st = createRace({ track, seats: SEATS, seed });
      while (st.phase !== 'finished') {
        const me = st.seals[0]!;
        let mine = expertInputs(st, 0);
        if (me.s < holdM * 1000) mine = mine.filter((i) => i.action !== 'boost' && i.action !== 'train-on');
        const ins: InputEvent[] = [...mine];
        for (let s = 1; s < SEATS; s++) ins.push(...botInputs(st, s));
        step(st, ins);
      }
      const me = st.seals[0]!;
      t.push(finishTime(st, me));
      cu.push(extra(me, 'catchupFish'));
      place.push(st.order.indexOf(0) + 1);
    }
    console.log(`  hold back to ${String(holdM).padStart(3)} m: median ${f1(q(t, 0.5))} s, mean ${f2(avg(t))} s, mean place ${f2(avg(place))}, catch-up fish ${f1(avg(cu))}`);
  }
}

console.log(`balance: ${off ? 'catch-up and coin nudge OFF' : 'rules as built'}`);
for (const track of Object.values(tracks)) {
  if (only !== undefined && track.id !== only) continue;
  console.log(`\n== ${track.name}`);
  field(track);
  console.log('profiles in a full field (seat 0):');
  profiles(track);
  console.log('sandbagging (expert, seat 0):');
  sandbag(track);
}
