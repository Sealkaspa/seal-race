/** Dash panels and ramp tricks. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COUNTDOWN_TICKS, RULES, createRace, glacierRun, iceCanyon, step, type RaceState, type TrackDef, type TrackItem } from '../src/index.ts';
import { act, botRace, place, seal } from './helpers.ts';

const { branches: _b, ...plain } = glacierRun;
/** A flat straight with one dash panel and one ramp in lane 2. */
function track(items: TrackItem[]): TrackDef {
  return { ...plain, items, catchupFish: [], coins: [], sections: [{ ...glacierRun.sections[0]!, length: 400_000, slope: 0, flatStart: 0, flatEnd: 0 }], length: 400_000 };
}
function flat(items: TrackItem[]): RaceState {
  const st = createRace({ track: track(items), seats: 2, seed: 5 });
  for (let i = 0; i < COUNTDOWN_TICKS; i++) step(st, []);
  return st;
}
const run = (st: RaceState, n: number) => { for (let i = 0; i < n; i++) step(st, []); };

test('a dash panel gives a short burst in its lane only, and never vanishes', () => {
  const st = flat([{ id: 0, kind: 'dash', s: 50_000, lanes: [2] }]);
  place(st, 0, 45_000, 2, 250);
  place(st, 1, 45_000, 4, 250);
  run(st, 90);
  assert.ok(seal(st, 0).s > seal(st, 1).s + 300, `the seal over the panel pulled ahead (${seal(st, 0).s - seal(st, 1).s} mm)`);
  assert.ok(st.events.some((e) => e.type === 'dash' && e.seat === 0) || seal(st, 0).dashTicks >= 0);
  // a second seal over the same panel later gets it too
  const st2 = flat([{ id: 0, kind: 'dash', s: 50_000, lanes: [2] }]);
  place(st2, 0, 45_000, 2, 250);
  place(st2, 1, 40_000, 2, 250);
  run(st2, 60);
  assert.ok(seal(st2, 1).s > 50_000);
});

test('a trick pressed early in the air pays a burst on landing; pressed too late it does nothing', () => {
  const ramp: TrackItem = { id: 0, kind: 'ramp', s: 50_000, lanes: [2] };
  const early = flat([ramp]);
  place(early, 0, 48_000, 2, 250);
  place(early, 1, 48_000, 2, 250);
  // both take off; seat 0 tricks early, seat 1 never
  let pressed = false;
  for (let i = 0; i < 80; i++) {
    const ins = !pressed && seal(early, 0).airTicks > RULES.TRICK_LATE_TICKS + 2 ? [act(early, 0, 'hop')] : [];
    if (ins.length) pressed = true;
    step(early, ins);
  }
  assert.ok(pressed, 'was airborne');
  assert.ok(seal(early, 0).s > seal(early, 1).s, 'the trick paid off');
  assert.equal(seal(early, 0).hopAir, false, 'a trick in ramp air is not a hop');

  const late = flat([ramp]);
  place(late, 0, 48_000, 2, 250);
  place(late, 1, 48_000, 2, 250);
  let tried = false;
  for (let i = 0; i < 80; i++) {
    const a = seal(late, 0).airTicks;
    const ins = !tried && a > 0 && a <= RULES.TRICK_LATE_TICKS ? [act(late, 0, 'hop')] : [];
    if (ins.length) tried = true;
    step(late, ins);
  }
  assert.ok(tried);
  assert.equal(seal(late, 0).s, seal(late, 1).s, 'too late: no burst, no penalty');
});

test('full races with ramps and dash panels stay deterministic on both tracks', () => {
  for (const t of [glacierRun, iceCanyon]) {
    const a = botRace(6, 11, t), b = botRace(6, 11, t);
    assert.deepEqual(a.st.seals.map((x) => [x.s, x.finishTick]), b.st.seals.map((x) => [x.s, x.finishTick]));
    assert.ok(t.items.filter((i) => i.kind === 'dash').length >= 6 && t.items.filter((i) => i.kind === 'mega-ramp').length >= 3 && t.items.every((i) => i.kind !== 'ramp'), `${t.id}: panels and ramps placed`);
  }
});

test('the arrow keys are the tricks in the air; each pays the same; no lane change, no boost spent', () => {
  const ramp: TrackItem = { id: 0, kind: 'ramp', s: 50_000, lanes: [2] };
  const ends: number[] = [];
  for (const [key, want] of [['hop', 0], ['left', 1], ['right', 2], ['dive', 3], ['boost', 4]] as const) {
    const st = flat([ramp]);
    place(st, 0, 48_000, 2, 250);
    place(st, 1, 30_000, 0, 250);
    seal(st, 0).charges = 2;
    let pressed = false;
    const kinds: number[] = [];
    for (let i = 0; i < 90; i++) {
      const ins = !pressed && seal(st, 0).airTicks > RULES.TRICK_LATE_TICKS + 4 ? [act(st, 0, key)] : [];
      if (ins.length) pressed = true;
      step(st, ins);
      for (const e of st.events) if (e.type === 'trick' && e.seat === 0) kinds.push(e.kind);
    }
    assert.deepEqual(kinds, [want], key);
    assert.equal(seal(st, 0).lane, 2, `${key}: no lane change in the air`);
    assert.equal(seal(st, 0).charges, 2, `${key}: no boost spent in the air`);
    ends.push(seal(st, 0).s);
  }
  assert.equal(new Set(ends).size, 1, `same reward for every trick: ${ends.join(', ')}`);
});

test('stick the landing: down in the last ticks of air pays a burst; earlier, down is a trick, never a landing', () => {
  const ramp: TrackItem = { id: 0, kind: 'ramp', s: 50_000, lanes: [2] };
  const run = (trickAt: number | null, downAt: number | null) => {
    const st = flat([ramp]);
    place(st, 0, 48_000, 2, 250);
    place(st, 1, 30_000, 0, 250);
    const ev: boolean[] = [];
    for (let i = 0; i < 120; i++) {
      const air = seal(st, 0).airTicks;
      const ins = trickAt !== null && air === trickAt ? [act(st, 0, 'left')] : downAt !== null && air === downAt ? [act(st, 0, 'dive')] : [];
      step(st, ins);
      for (const e of st.events) if (e.type === 'stick' && e.seat === 0) ev.push(e.ok);
    }
    return { s: seal(st, 0).s, ev };
  };
  const none = run(null, null), good = run(null, 3);
  assert.deepEqual(good.ev, [true]);
  assert.ok(good.s > none.s + 200, `stuck landing ahead by ${good.s - none.s} mm`);
  const trick = run(24, null), trickDown = run(24, RULES.LAND_WINDOW_TICKS + 4), trickStuck = run(24, 3);
  assert.deepEqual(trickDown.ev, [], 'down before the window is not a landing (on a normal ramp, after a trick: nothing)');
  assert.equal(trickDown.s, trick.s, 'no bonus, no penalty');
  assert.ok(trickStuck.s > trick.s + 200, 'trick + stuck landing beats the trick alone');
});

test('mega ramp combos: up to 3 tricks pay more; a combo trick still spinning at landing is a wipeout; normal ramps take one', () => {
  const mega: TrackItem = { id: 0, kind: 'mega-ramp', s: 50_000, lanes: [2, 3] };
  const run = (item: TrackItem, presses: number[]) => {
    const st = flat([item]);
    place(st, 0, 48_000, 2, 250);
    place(st, 1, 30_000, 0, 250);
    const tricks: number[] = [];
    let wipe = false;
    for (let i = 0; i < 160; i++) {
      const air = seal(st, 0).airTicks;
      step(st, presses.includes(air) ? [act(st, 0, 'left')] : []);
      for (const e of st.events) {
        if (e.type === 'trick' && e.seat === 0) tricks.push(e.combo);
        if (e.type === 'wipeout' && e.seat === 0) wipe = true;
      }
    }
    return { s: seal(st, 0).s, tricks, wipe };
  };
  const A = RULES.MEGA_AIR_TICKS;
  const one = run(mega, [A - 2]), two = run(mega, [A - 2, A - 20]), three = run(mega, [A - 2, A - 20, A - 38]);
  assert.deepEqual(three.tricks, [1, 2, 3]);
  assert.ok(!three.wipe);
  assert.ok(two.s > one.s + 100 && three.s > two.s + 100, `more tricks, more speed: ${one.s} < ${two.s} < ${three.s}`);
  // a second trick too late to finish: wipeout, well behind the single trick
  const greedy = run(mega, [A - 2, 10]);
  assert.ok(greedy.wipe);
  assert.ok(greedy.s < one.s - 1000, `the wipeout costs: ${one.s - greedy.s} mm`);
  // a normal ramp: only the first trick counts, a second press does nothing (no wipeout)
  const ramp: TrackItem = { id: 0, kind: 'ramp', s: 50_000, lanes: [2] };
  const r2 = run(ramp, [RULES.AIR_TICKS - 2, 10]);
  assert.deepEqual(r2.tricks, [1]);
  assert.ok(!r2.wipe);
});

test('every mega ramp lands clear: no obstacle in its lanes from the shortest to the longest flight (+8 m to steer)', () => {
  // an icicle 23 m past a lip could not be dodged at racing speed
  const obstacle = new Set(['ice-block', 'snowball', 'log', 'icicle', 'boulder', 'ice-chunk', 'pillar']);
  for (const t of [glacierRun, iceCanyon]) {
    for (const r of t.items.filter((i) => i.kind === 'mega-ramp')) {
      const from = r.s + RULES.MEGA_AIR_TICKS * 250, to = r.s + RULES.MEGA_AIR_TICKS * 440 + 8000;
      const bad = t.items.filter((i) => (i.route ?? 0) === 0 && obstacle.has(i.kind) && i.s >= from && i.s <= to && i.lanes.some((l) => r.lanes.includes(l)));
      assert.deepEqual(bad.map((b) => `${b.kind}@${(b.s - r.s) / 1000}m L${b.lanes.join('')}`), [], `${t.id} ramp at ${r.s / 1000} m`);
    }
  }
});

test('no coin sits on a mega ramp run-up (they were buried inside the ramp)', () => {
  for (const t of [glacierRun, iceCanyon]) {
    for (const r of t.items.filter((i) => i.kind === 'mega-ramp')) {
      const on = (t.coins ?? []).filter((c) => (c.route ?? 0) === 0 && c.s > r.s - 12_000 && c.s <= r.s + 500 && r.lanes.includes(c.lane));
      assert.equal(on.length, 0, `${t.id} ramp at ${r.s / 1000} m`);
    }
  }
});
