/** The probe's model, Auto's between-race rules, the 30 fps pacing and the timestamped inputs. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIT_SHARE, PROBE_BIG_MP, TIER_REF, ballastShare, tierCostRatio, fitProbe, pickTier, predictTier, slowness, tierMp } from '../src/render/quality/probeModel.ts';
import { atLeastClean, cleanFloor, decideAfterRace, headroomTier, withFlipLock } from '../src/render/quality/autoRules.ts';
import { histP90, HIST_BIN_MS, HIST_BINS } from '../src/render/quality/controller.ts';
import type { LearnState, RaceRecord } from '../src/render/quality/autoRules.ts';
import { cappedFps, pacedFrames, vsyncDivisor } from '../src/render/quality/pacingModel.ts';
import { takeUpTo, tickEnds } from '../src/game/inputTiming.ts';

// ---- probe model -------------------------------------------------------------------------------------

test('fitProbe: recovers a and b from two sizes, robust to noise', () => {
  const a = 1.2, b = 3.5;
  const samples = [];
  for (let i = 0; i < 10; i++) {
    samples.push({ mp: 0.9216, ms: a + b * 0.9216 + (i === 3 ? 9 : (i % 3) * 0.05) });
    samples.push({ mp: 0.2304, ms: a + b * 0.2304 + (i % 2) * 0.05 });
  }
  const f = fitProbe(samples);
  assert.ok(Math.abs(f.a - a) < 0.15, `a ${f.a}`);
  assert.ok(Math.abs(f.b - b) < 0.2, `b ${f.b}`);
  // a negative intercept from noise becomes all per-pixel
  const g = fitProbe([{ mp: 0.9216, ms: 1 }, { mp: 0.2304, ms: 0.5 }]);
  assert.ok(g.a >= 0 && g.b > 0);
});

const SCREEN = { cssW: 1440, cssH: 900, dpr: 2 };

/** A synthetic GPU k times slower than the calibration Mac (its probe on MEDIUM, Glacier). */
function gpu(k: number, probeTier: 'low' | 'medium' | 'high' = 'medium', track: 'glacier-run' | 'ice-canyon' = 'glacier-run') {
  const big = k * TIER_REF[track][probeTier].probe;
  return { a: big * 0.4, b: (big * 0.6) / PROBE_BIG_MP };
}

test('pickTier: the calibration Mac gets HIGH, slower GPUs step down, nothing above HIGH from the probe', () => {
  assert.equal(pickTier(gpu(1), 'medium', SCREEN, 60, 0, 10).tier, 'high');
  assert.equal(pickTier(gpu(1, 'medium', 'ice-canyon'), 'medium', SCREEN, 60, 0, 10, 'ice-canyon').tier, 'high', 'also on Ice Canyon');
  assert.equal(pickTier(gpu(0.3), 'medium', SCREEN, 60, 0, 10).tier, 'high', 'never ULTRA from a probe');
  assert.ok(pickTier(gpu(0.3), 'medium', SCREEN, 60, 0, 10).ultraFits);
  assert.ok(!pickTier(gpu(1), 'medium', SCREEN, 60, 0, 10).ultraFits, 'ULTRA does not fit the calibration Mac (29-42 fps measured)');
  assert.equal(pickTier(gpu(1.5), 'medium', SCREEN, 60, 0, 10).tier, 'medium');
  assert.equal(pickTier(gpu(2.5), 'medium', SCREEN, 60, 0, 10).tier, 'low');
  assert.equal(pickTier(gpu(12), 'medium', SCREEN, 60, 0, 10).tier, 'low');
  assert.ok(Math.abs(slowness(gpu(2), 'medium') - 2) < 1e-9);
});

test('ballastShare: K ms/MP in the race and in the probe give the same slowness', () => {
  for (const track of ['glacier-run', 'ice-canyon'] as const) {
    for (const P of ['low', 'medium', 'high'] as const) {
      const r = TIER_REF[track][P];
      const mp = { low: 0.936, medium: 2.025, high: 2.916 }[P];
      const K = 4;
      const frame = r.a + r.b * mp;
      const probeWith = r.probe + K * ballastShare(P, track) * PROBE_BIG_MP;
      assert.ok(Math.abs(probeWith / r.probe - (frame + K * mp) / frame) < 1e-9, `${track} ${P}`);
    }
  }
});

test('pickTier: same machine, different probe tier, same answer (the ratios cancel)', () => {
  const k = 1.6;
  for (const probeTier of ['low', 'medium', 'high'] as const) {
    assert.equal(pickTier(gpu(k, probeTier), probeTier, SCREEN, 60, 0, 10).tier, pickTier(gpu(k), 'medium', SCREEN, 60, 0, 10).tier, probeTier);
  }
});

test('pickTier: budget follows the display and the cap; a slow CPU lowers the pick', () => {
  const f = gpu(2.6);
  const at60 = pickTier(f, 'medium', SCREEN, 60, 0, 8);
  const at30 = pickTier(f, 'medium', SCREEN, 60, 30, 8);
  assert.ok(at30.budgetMs > at60.budgetMs);
  assert.ok(['low', 'medium', 'high'].indexOf(at30.tier) >= ['low', 'medium', 'high'].indexOf(at60.tier));
  assert.equal(pickTier(f, 'medium', SCREEN, 144, 0, 8).budgetMs, at60.budgetMs, 'never chases above 60');
  const slowCpu = pickTier(gpu(1), 'medium', SCREEN, 60, 0, 12 * 4);
  assert.notEqual(slowCpu.tier, 'high');
  // every pick fits its share of the budget
  for (const k of [0.5, 1, 2, 3, 5]) {
    const v = pickTier(gpu(k), 'medium', SCREEN, 60, 0, 8);
    if (v.tier !== 'low') assert.ok(v.pred[v.tier] <= FIT_SHARE * v.budgetMs);
  }
});

test('tierMp: LOW renders far fewer pixels than HIGH on the same screen', () => {
  assert.ok(tierMp('low', 1440, 900, 2) < 0.5 * tierMp('high', 1440, 900, 2));
  assert.ok(tierMp('low', 1920, 1080, 1) < tierMp('medium', 1920, 1080, 1));
  assert.ok(predictTier(gpu(1), 'medium', 'low', 1, 2.5) < predictTier(gpu(1), 'medium', 'high', 1, 2.5));
});

// ---- between races -----------------------------------------------------------------------------------

const rec = (n: number, tier: RaceRecord['tier'], over: Partial<RaceRecord> = {}): RaceRecord => ({
  tier, n, missPct: 0.3, rungMax: 0, rungP50: 0, deepShare: 0, atBottom: false, ...over,
});
const state = (tier: RaceRecord['tier'], races: RaceRecord[], extra: Partial<LearnState> = {}): LearnState => ({
  tier, races, changes: [], lockUntil: 0, capAllowed: true, ...extra,
});

test('demotion: 2 of the last 3 races in the demotion zone or missing frames', () => {
  assert.deepEqual(decideAfterRace(state('high', [rec(1, 'high', { deepShare: 0.6 })])), {});
  const d = decideAfterRace(state('high', [rec(1, 'high', { deepShare: 0.6 }), rec(2, 'high'), rec(3, 'high', { missPct: 12 })]));
  assert.equal(d.tier, 'medium');
  assert.equal(decideAfterRace(state('low', [rec(1, 'low', { missPct: 12 }), rec(2, 'low', { missPct: 12 })])).tier, undefined, 'nothing below LOW');
});

test('promotion: 2 clean races ask for a probe at the next tier (never straight up)', () => {
  const d = decideAfterRace(state('medium', [rec(1, 'medium'), rec(2, 'medium')]));
  assert.equal(d.probeFor, 'high');
  assert.equal(d.tier, undefined);
  assert.equal(decideAfterRace(state('high', [rec(1, 'high'), rec(2, 'high')])).probeFor, 'ultra');
  assert.equal(decideAfterRace(state('ultra', [rec(1, 'ultra'), rec(2, 'ultra')])).probeFor, undefined);
  assert.equal(decideAfterRace(state('medium', [rec(1, 'medium'), rec(2, 'medium', { rungMax: 1 })])).probeFor, undefined);
});

test('measured headroom: one clean race on a fast display whose frames leave room goes one tier up', () => {
  // a 165 Hz display holding its rate on MEDIUM: 6.25 ms x the HIGH cost ratio fits 90 % of 16.7 ms
  const fast = { p90Ms: 6.25, hz: 165 };
  assert.ok(tierCostRatio('medium', 'high') > 1.4 && tierCostRatio('medium', 'high') < 2);
  const d = decideAfterRace(state('medium', [rec(1, 'medium', fast)]));
  assert.equal(d.tier, 'high');
  assert.equal(headroomTier(rec(1, 'low', fast)), 'medium');
  // HIGH -> ULTRA needs ULTRA's extra headroom: 6.25 ms at 165 Hz is not enough
  assert.equal(headroomTier(rec(1, 'high', fast)), null);
  assert.equal(headroomTier(rec(1, 'ultra', fast)), null);
  // 60 Hz shows no headroom (every interval is the vsync); too slow; not clean; capped; no measurement
  assert.equal(headroomTier(rec(1, 'medium', { p90Ms: 6.25, hz: 60 })), null);
  assert.equal(headroomTier(rec(1, 'medium', { p90Ms: 12, hz: 120 })), null);
  assert.equal(headroomTier(rec(1, 'medium', { ...fast, rungMax: 1 })), null);
  assert.equal(headroomTier(rec(1, 'medium', { ...fast, missPct: 2 })), null);
  assert.equal(headroomTier(rec(1, 'medium', { ...fast, capped: true })), null);
  assert.equal(headroomTier(rec(1, 'medium', { hz: 165 })), null);
  // a recent demotion: the flip-flop lock keeps the lower tier
  const locked = decideAfterRace(state('medium', [rec(4, 'medium', fast)], { changes: [{ dir: -1, n: 3 }] }));
  assert.equal(locked.tier, undefined);
  assert.equal(locked.lockUntil, 14);
});

test('the race histogram: 90th percentile of full-quality frame intervals', () => {
  const h = new Array<number>(HIST_BINS).fill(0);
  assert.equal(histP90(h), 0);
  h[Math.floor(6.06 / HIST_BIN_MS)] = 950;
  h[Math.floor(14 / HIST_BIN_MS)] = 50;
  assert.equal(histP90(h), 6.25);
  h[Math.floor(14 / HIST_BIN_MS)] = 200;
  assert.equal(histP90(h), 14.25);
});

test('flip-flop: opposite changes within 5 races lock the tier for 10; a promotion yields, a demotion goes ahead', () => {
  const s = state('high', [], { changes: [{ dir: 1, n: 3 }] });
  const down = withFlipLock(s, -1, 5, { tier: 'medium' });
  assert.equal(down.tier, 'medium');
  assert.equal(down.lockUntil, 15);
  const s2 = state('medium', [], { changes: [{ dir: -1, n: 3 }] });
  const up = withFlipLock(s2, 1, 6, { tier: 'high' });
  assert.equal(up.tier, undefined);
  assert.equal(up.lockUntil, 16);
  // locked: no demotion during the lock
  const locked = decideAfterRace(state('high', [rec(10, 'high', { missPct: 20 }), rec(11, 'high', { missPct: 20 })], { lockUntil: 15 }));
  assert.equal(locked.tier, undefined);
  // no oscillation over 3 races at a stable machine: a clean, then bad, then clean pattern never flips twice
  const changes: { dir: 1 | -1; n: number }[] = [];
  let tier: RaceRecord['tier'] = 'high';
  let lockUntil = 0;
  const races: RaceRecord[] = [];
  const pattern = [{}, { missPct: 9 }, {}, { missPct: 9 }, {}, { missPct: 9 }, {}, { missPct: 9 }];
  pattern.forEach((p, i) => {
    races.push(rec(i + 1, tier, p));
    const d = decideAfterRace({ tier, races, changes, lockUntil, capAllowed: false });
    if (d.lockUntil) lockUntil = d.lockUntil;
    if (d.tier) { changes.push({ dir: -1, n: i + 1 }); tier = d.tier; }
  });
  assert.ok(changes.every((c) => c.dir === -1), 'only ever down: never back and forth');
  assert.ok(changes.length <= 2, `changes ${changes.length}`);
});

test('clean floor: never below the tier the last race measured clean, whatever proposes it', () => {
  // a mid-range machine: Medium from the prior, a clean race (0.11 % missed, rung 0), then the probe said LOW
  const races = [rec(1, 'medium', { missPct: 0.11 })];
  assert.equal(cleanFloor(races), 'medium');
  assert.equal(atLeastClean('low', races), 'medium', 'a LOW verdict keeps MEDIUM');
  assert.equal(atLeastClean('high', races), 'high', 'a higher verdict still applies');
  // not clean: a rung was used, or > 1 % of frames missed
  assert.equal(atLeastClean('low', [rec(1, 'medium', { rungMax: 1 })]), 'low');
  assert.equal(atLeastClean('low', [rec(1, 'medium', { missPct: 2 })]), 'low');
  // only the LAST race counts: a clean race followed by a bad one is no floor
  assert.equal(atLeastClean('low', [rec(1, 'medium'), rec(2, 'medium', { missPct: 12 })]), 'low');
  // ULTRA is only ever reached by promotion: a clean ULTRA race floors at HIGH
  assert.equal(atLeastClean('medium', [rec(1, 'ultra')]), 'high');
  assert.equal(cleanFloor([]), null);
  // and no demotion right after a clean race on the tier
  const s = state('medium', [rec(1, 'medium', { missPct: 12 }), rec(2, 'medium', { deepShare: 0.6 }), rec(3, 'medium')], { lockUntil: 0 });
  assert.equal(decideAfterRace(s).tier, undefined);
});

test('the 30 fps cap: twice on LOW at the last rung still missing > 15 %', () => {
  const bad = { atBottom: true, missPct: 20, rungMax: 6, deepShare: 0.8 };
  assert.equal(decideAfterRace(state('low', [rec(1, 'low', bad)])).cap, undefined);
  assert.equal(decideAfterRace(state('low', [rec(1, 'low', bad), rec(2, 'low', bad)])).cap, true);
  assert.equal(decideAfterRace(state('low', [rec(1, 'low', bad), rec(2, 'low', bad)], { capAllowed: false })).cap, undefined, 'only with frame rate on Auto');
  assert.equal(decideAfterRace(state('low', [rec(1, 'low', bad), rec(2, 'low', { ...bad, missPct: 10 })])).cap, undefined);
});

// ---- 30 fps pacing -------------------------------------------------------------------------------------

test('pacing: frame spacing is constant on 60/75/120/144 Hz displays', () => {
  for (const hz of [60, 75, 120, 144]) {
    const div = vsyncDivisor(hz, 30);
    const vs = Array.from({ length: 600 }, (_, i) => (i * 1000) / hz);
    const frames = pacedFrames(vs, div);
    const gaps = frames.slice(1).map((t, i) => t - frames[i]!);
    const lo = Math.min(...gaps), hi = Math.max(...gaps);
    assert.ok(hi - lo < 1e-6, `${hz} Hz: ${lo}..${hi}`);
    assert.ok(Math.abs(gaps[0]! - (1000 * div) / hz) < 1e-6);
  }
  assert.equal(vsyncDivisor(60, 30), 2);
  assert.equal(vsyncDivisor(120, 30), 4);
  assert.equal(vsyncDivisor(144, 30), 5);
  assert.equal(vsyncDivisor(75, 30), 2);
  assert.equal(vsyncDivisor(30, 30), 1, 'a 30 Hz display: every vsync');
  assert.equal(cappedFps(144, 30), 28.8);
});

test('pacing: a late frame lands one vsync later and the counter does not catch up', () => {
  const vs = Array.from({ length: 20 }, (_, i) => i * 16.7);
  const frames = pacedFrames(vs, 2, new Set([3]));
  const gaps = frames.slice(1).map((t, i) => +(t - frames[i]!).toFixed(1));
  assert.ok(gaps.includes(50.1), 'one gap of 3 vsyncs');
  assert.equal(gaps.filter((g) => g < 33).length, 0, 'never a short frame to catch up');
});

// ---- timestamped inputs --------------------------------------------------------------------------------

test('input timing: two keys 20 ms apart in one 33 ms frame land on different ticks', () => {
  const DT = 1 / 60;
  const now = 1000;
  // a 30 fps frame: 33.3 ms of time to step = 2 ticks
  const ends = tickEnds(now, 2 * DT + 0.001, DT, 8);
  assert.equal(ends.length, 2);
  assert.ok(Math.abs(ends[0]! - (now - 17.67)) < 0.1, `first tick ends ${ends[0]}`);
  assert.equal(ends[1], Infinity);
  const queue = [{ a: 'left', t: now - 28 }, { a: 'boost', t: now - 8 }];
  const tick0 = takeUpTo(queue, ends[0]!);
  const tick1 = takeUpTo(queue, ends[1]!);
  assert.deepEqual(tick0.map((q) => q.a), ['left']);
  assert.deepEqual(tick1.map((q) => q.a), ['boost']);
});

test('input timing: at 60 fps every frame is one tick and takes everything (unchanged)', () => {
  const ends = tickEnds(500, 1 / 60 + 0.002, 1 / 60, 8);
  assert.deepEqual(ends, [Infinity]);
  assert.deepEqual(tickEnds(500, 0.01, 1 / 60, 8), [], 'no tick this frame: presses wait');
});
