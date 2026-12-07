/**
 * Does a rule decide who wins? Runs the same all-bot fields (same seeds) twice,
 * with rule set A and rule set B, and compares the results race by race:
 * how often the winner changes, the top skill band's share of wins, and the
 * place changes further back (2nd-5th and 6th-10th separately).
 *
 *   node --experimental-strip-types tools/winner.ts <seeds> <track|all> "<A overrides>" "<B overrides>"
 *   e.g. tools/winner.ts 200 all "STORM_DIST=0" ""          (storm off vs on)
 *        tools/winner.ts 200 all "CATCHUP_LEVELS=0 STORM_DIST=0" "STORM_DIST=0"   (catch-up off vs on)
 *
 * Overrides are RULE=integer, space separated, applied in this process only.
 * A tool, not the referee: floats for statistics.
 */
import { COUNTDOWN_TICKS, RULES, SEATS, TICK_HZ, botInputs, botSkill, createRace, step, tracks, type InputEvent, type TrackDef } from '../src/index.ts';

const seeds = Number(process.argv[2] ?? 200);
const only = process.argv[3] && process.argv[3] !== 'all' ? process.argv[3] : undefined;
const parse = (x: string | undefined): Record<string, number> =>
  Object.fromEntries((x ?? '').split(/\s+/).filter(Boolean).map((kv) => { const [k, v] = kv.split('='); return [k!, Number(v)]; }));
const A = parse(process.argv[4]);
const B = parse(process.argv[5]);
const base = { ...(RULES as unknown as Record<string, number>) };
const keys = [...new Set([...Object.keys(A), ...Object.keys(B)])];

function race(track: TrackDef, seed: number, ov: Record<string, number>): { order: number[]; t: number[]; storm: number; helped: boolean[] } {
  const r = RULES as unknown as Record<string, number>;
  for (const k of keys) r[k] = ov[k] ?? base[k]!;
  const st = createRace({ track, seats: SEATS, seed });
  while (st.phase !== 'finished') {
    const ins: InputEvent[] = [];
    for (let s = 0; s < SEATS; s++) ins.push(...botInputs(st, s));
    step(st, ins);
  }
  // helped: took catch-up fish, or got the storm charge
  return { helped: st.seals.map((x) => x.catchupFish > 0 || x.stormGrant === 1), order: st.order.slice(), t: st.seals.map((x) => (x.finishTick + 1 - COUNTDOWN_TICKS) / TICK_HZ), storm: st.stormTick < 0 ? NaN : (st.stormTick - COUNTDOWN_TICKS) / TICK_HZ };
}
const pct = (n: number, d: number): string => `${((n / Math.max(1, d)) * 100).toFixed(1)} %`;
const med = (a: number[]): number => { const s = a.filter((x) => !Number.isNaN(x)).sort((x, y) => x - y); return s[Math.floor(s.length / 2)] ?? NaN; };

console.log(`A: ${process.argv[4] || '(as built)'}  vs  B: ${process.argv[5] || '(as built)'}`);
for (const track of Object.values(tracks)) {
  if (only !== undefined && track.id !== only) continue;
  let helpedWin = 0, winChange = 0, topA = 0, topB = 0, frontChange = 0, backChange = 0, frontMoves = 0, backMoves = 0;
  const spreadA: number[] = [], spreadB: number[] = [], storm: number[] = [];
  for (let k = 1; k <= seeds; k++) {
    const seed = k + 7000;
    const a = race(track, seed, A);
    const b = race(track, seed, B);
    storm.push(b.storm);
    const top = (o: number[]): boolean => botSkill(seed, o[0]!) >= 75;
    if (a.order[0] !== b.order[0]) { winChange++; if (b.helped[b.order[0]!]) helpedWin++; }
    if (top(a.order)) topA++;
    if (top(b.order)) topB++;
    let f = 0, bk = 0;
    for (let seat = 0; seat < SEATS; seat++) {
      const pa = a.order.indexOf(seat), pb = b.order.indexOf(seat);
      if (pa === pb) continue;
      if (pa >= 1 && pa <= 4) { f++; frontMoves += Math.abs(pa - pb); }
      else if (pa >= 5) { bk++; backMoves += Math.abs(pa - pb); }
    }
    if (f) frontChange++;
    if (bk) backChange++;
    const sp = (t: number[]): number => Math.max(...t) - Math.min(...t);
    spreadA.push(sp(a.t)); spreadB.push(sp(b.t));
  }
  console.log(`== ${track.name} (${seeds} races): winner changed in ${winChange} (${pct(winChange, seeds)}), to a seal the rule helped in ${helpedWin} | top skill band wins A ${pct(topA, seeds)} B ${pct(topB, seeds)}` +
    ` | 2nd-5th reshuffled in ${pct(frontChange, seeds)} (mean ${(frontMoves / seeds).toFixed(2)} places moved per race), 6th-10th in ${pct(backChange, seeds)} (${(backMoves / seeds).toFixed(2)})` +
    ` | spread median A ${med(spreadA).toFixed(2)} s B ${med(spreadB).toFixed(2)} s | storm at ${med(storm).toFixed(1)} s (B)`);
}
