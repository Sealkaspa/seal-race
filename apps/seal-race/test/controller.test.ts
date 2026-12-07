/** The runtime controller (synthetic frame-time feeds) and its ladders. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QualityController, WINDOW_S } from '../src/render/quality/controller.ts';
import { LADDERS, ladderState, nextRung } from '../src/render/quality/ladder.ts';
import { INSTANT_KEYS, PROFILES, TIERS } from '../src/render/look/profile.ts';

/** Feed `seconds` of frames from `gen(i, t)` -> [interval ms, work ms]; returns the steps. */
function feed(c: QualityController, clock: { t: number }, seconds: number, gen: (i: number, t: number) => [number, number], held = false) {
  const steps = [];
  let i = 0;
  const end = clock.t + seconds;
  while (clock.t < end) {
    const [dt, work] = gen(i++, clock.t);
    clock.t += dt / 1000;
    const ev = c.frame(dt, work, clock.t, held, true);
    if (ev) steps.push(ev);
  }
  return steps;
}

const smooth60 = (): [number, number] => [16.7, 4];
const halfMissed = (i: number): [number, number] => [i % 2 ? 33.3 : 16.7, 4];
const thirdMissed = (i: number): [number, number] => [i % 3 === 0 ? 33.3 : 16.7, 4];

test('ladders: instant knobs only, and every rung changes something', () => {
  const instant = new Set<string>(INSTANT_KEYS);
  for (const t of TIERS) {
    const rungs = LADDERS[t];
    assert.ok(rungs.length >= 3, t);
    for (let i = 0; i < rungs.length; i++) {
      const r = rungs[i]!;
      const k = r.knobs ? r.knobs(PROFILES[t]) : {};
      for (const key of Object.keys(k)) assert.ok(instant.has(key), `${t} rung ${i}: ${key} is not instant`);
      assert.ok(r.scale !== undefined || r.aoOff || r.msaa !== undefined || Object.keys(k).length, `${t} rung ${i} is empty`);
    }
    // the deepest state never goes below the tier's own floor
    const all = rungs.map((_, i) => i);
    assert.ok(ladderState(t, all, PROFILES[t]).scale >= PROFILES[t].scaleMin - 1e-9);
  }
  // CPU rungs exist on every tier (the CPU branch has somewhere to go)
  for (const t of TIERS) assert.ok(nextRung(t, [], true) >= 0, t);
});

test('60 Hz: a 16.7/33.3 mix steps down about once a second, then holds', () => {
  const c = new QualityController('high');
  const clock = { t: 0 };
  const steps = feed(c, clock, 3.1, thirdMissed);
  assert.ok(steps.length >= 1 && steps.length <= 2, `steps ${steps.length}`);
  assert.equal(steps[0]!.dir, 1);
  assert.equal(steps[0]!.why, 'gpu');
  // smooth again: no further steps down, and no step up before the up-wait (4 s of good windows)
  const after = feed(c, clock, 3, smooth60);
  assert.equal(after.filter((e) => e.dir > 0).length, 0);
  assert.equal(after.filter((e) => e.dir < 0).length, 0, 'not before 4 s of headroom (plus the cool-down)');
  const later = feed(c, clock, 3, smooth60);
  assert.ok(later.some((e) => e.dir < 0), 'climbs back with headroom');
});

test('120 Hz: 60 fps frames on a 120 Hz screen are fine (target min(60, refresh))', () => {
  const c = new QualityController('high');
  c.targetMs = 1000 / 60;
  const clock = { t: 0 };
  // a 120 Hz display drawing every other vsync: 16.7 ms; drawing every vsync: 8.3 ms
  assert.equal(feed(c, clock, 10, (i) => [i % 3 ? 8.3 : 16.7, 3]).length, 0);
});

test('a single 200 ms spike never steps', () => {
  const c = new QualityController('high');
  const clock = { t: 0 };
  const steps = feed(c, clock, 10, (i) => [i === 200 ? 200 : 16.7, 4]);
  assert.equal(steps.length, 0);
  // nor do a few GC-sized hitches inside one window
  assert.equal(feed(c, clock, 10, (i) => [i % 40 === 0 ? 33.3 : 16.7, 4]).length, 0);
});

test('a slow thermal ramp walks down gradually, one rung at a time', () => {
  const c = new QualityController('medium');
  const clock = { t: 0 };
  // the GPU slows over 20 s: more and more frames miss
  // (a low-discrepancy sequence instead of Math.random: the share of misses per window follows the ramp)
  const steps = feed(c, clock, 20, (i, t) => [(i * 0.6180339887) % 1 < Math.min(0.4, t / 40) ? 33.3 : 16.7, 4]);
  assert.ok(steps.length >= 2, `steps ${steps.length}`);
  for (const s of steps) assert.ok(s.dir === 1 && (s.why === 'gpu' || s.why === 'cpu'), 'never panics on a ramp');
  for (let i = 1; i < steps.length; i++) assert.ok(steps[i]!.at - steps[i - 1]!.at >= 1.5 - 1e-6, 'cool-down between steps');
});

test('panic: two very slow windows drop two rungs at once', () => {
  const c = new QualityController('high');
  const clock = { t: 0 };
  const steps = feed(c, clock, 1.2, () => [50, 4]);
  assert.equal(steps.length, 1);
  assert.equal(steps[0]!.why, 'panic');
  assert.equal(c.depth, 2);
});

test('holds (hidden tab, loading, countdown) reset the windows: no step', () => {
  const c = new QualityController('high');
  const clock = { t: 0 };
  assert.equal(feed(c, clock, 5, () => [40, 4], true).length, 0, 'held frames never judge');
  // a hidden tab: the browser stops rAF, the next interval is huge -> reset, no step
  assert.equal(feed(c, clock, 0.3, () => [16.7, 4]).length, 0);
  assert.equal(c.frame(5000, 2, clock.t + 5, false), null);
  assert.equal(c.depth, 0);
});

test('oscillation: three failed climbs lock the ladder for the race', () => {
  const c = new QualityController('high');
  const clock = { t: 0 };
  // a GPU that is just too slow at full scale and fine one rung down: the climb keeps failing
  const gen = (): [number, number] => [c.depth === 0 ? 33.3 : 16.7, 4];
  feed(c, clock, 240, gen);
  assert.ok(c.locked, `locked after ${c.flips} flips`);
  assert.ok(c.flips >= 3);
  const ups = c.log.filter((e) => e.dir < 0).length;
  assert.ok(ups <= 7, `climbs ${ups}`);
  assert.equal(c.upWait, 32, 'the wait doubled at each failure');
  // once locked: stays down
  const before = c.depth;
  feed(c, clock, 120, smooth60);
  assert.equal(c.depth, before);
  // the next race may try again
  c.beginRace();
  assert.equal(c.locked, false);
});

test('CPU-bound frames skip the resolution rungs', () => {
  const c = new QualityController('high');
  const clock = { t: 0 };
  const steps = feed(c, clock, 3.2, (i) => [i % 2 ? 33.3 : 16.7, 14]);
  assert.ok(steps.length >= 1);
  for (const s of steps) {
    assert.equal(s.why, 'cpu');
    assert.equal(LADDERS.high[s.rung]!.scale, undefined, 'no resolution rung for a CPU-bound frame');
    assert.ok(LADDERS.high[s.rung]!.cpu);
  }
});

test('CPU-bound is judged on the heavy frames (p90 of main-thread work), not the median', () => {
  // a slow CPU (6x throttle): most frames 8 ms of main-thread work and on time, every 5th one 15 ms
  // and late. The median (8 ms) looked like a GPU-bound frame and the ladder lowered the resolution
  // (0.9 scale for nothing); the p90 (15 ms > 0.75 x 16.7) says CPU.
  const gen = (i: number): [number, number] => (i % 5 === 0 ? [33.3, 15] : [16.7, 8]);
  const c = new QualityController('low');
  const clock = { t: 0 };
  const steps = feed(c, clock, 3.2, gen);
  assert.ok(steps.length >= 1, 'it steps (a fifth of the frames missed)');
  for (const s of steps) {
    assert.equal(s.why, 'cpu');
    assert.ok(s.w.work < 0.75 * c.targetMs, 'the median alone would have said GPU');
    assert.ok(s.w.workP90 > 0.75 * c.targetMs);
    assert.equal(LADDERS.low[s.rung]!.scale, undefined, 'no resolution rung');
  }
  // a GPU-bound feed with the same misses but light main-thread work still walks the resolution rungs
  const g = new QualityController('low');
  const gsteps = feed(g, { t: 0 }, 3.2, (i) => (i % 5 === 0 ? [33.3, 5] : [16.7, 4]));
  assert.ok(gsteps.length >= 1);
  assert.equal(gsteps[0]!.why, 'gpu');
  assert.notEqual(LADDERS.low[gsteps[0]!.rung]!.scale, undefined);
});

test('verify by effect: a resolution step that does not help marks the frame CPU-bound', () => {
  const c = new QualityController('high');
  const clock = { t: 0 };
  // GPU-looking (little main-thread work) but nothing changes with resolution: back-pressure in the driver
  const steps = feed(c, clock, 12, (i) => [i % 3 === 0 ? 33.3 : 20, 3]);
  assert.ok(c.resIneffective, 'flagged');
  const first = steps[0]!;
  assert.notEqual(LADDERS.high[first.rung]!.scale, undefined, 'the first step was a resolution one');
  const later = steps.slice(1);
  assert.ok(later.length >= 1);
  for (const s of later.slice(-2)) assert.equal(s.why, 'cpu');
});

test('race statistics: miss share, depth, demotion zone', () => {
  const c = new QualityController('low');
  const clock = { t: 0 };
  // a GPU cost that follows the render scale, never cheap enough: the ladder walks to its last rung
  const missAt = () => {
    const sc = ladderState('low', c.stack, PROFILES.low).scale;
    return Math.min(1, (14 + 14 * sc * sc - 16.7) / 16.7);
  };
  feed(c, clock, 40, (i) => [(i * 0.6180339887) % 1 < missAt() ? 33.3 : 16.7, 4]);
  const s = c.summary();
  assert.ok(s.missPct > 15 && s.missPct < 50, `miss ${s.missPct}`);
  assert.equal(s.rungMax, LADDERS.low.length, 'walked to the bottom');
  assert.ok(s.deepShare > 0.2);
  assert.ok(s.frames > 1000);
});

test('disabled ("Adjust resolution automatically" off): the stack stays empty', () => {
  const c = new QualityController('high');
  c.enabled = false;
  const clock = { t: 0 };
  assert.equal(feed(c, clock, 10, () => [50, 4]).length, 0);
  assert.equal(c.depth, 0);
});

test('window length is half a second', () => {
  assert.equal(WINDOW_S, 0.5);
});
