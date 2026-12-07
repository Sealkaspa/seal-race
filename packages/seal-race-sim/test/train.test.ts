/** Seal Train: link, tuck, latch, reward, slingshot, state for the HUD. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COUNTDOWN_TICKS,
  FP,
  RULES,
  cloneRace,
  createRace,
  glacierRun,
  hashState,
  step,
  trainMeter,
  type InputEvent,
  type RaceState,
  type TrackDef,
} from '../src/index.ts';
import { act, place, seal } from './helpers.ts';

/** A long, even, empty straight (slope 600), so only the train changes speeds. */
const { branches: _unused, ...plain } = glacierRun;
const FLAT: TrackDef = {
  ...plain,
  items: [],
  sections: [{ ...glacierRun.sections[0]!, length: 900_000, slope: 600, flatStart: 0, flatEnd: 0 }],
  length: 900_000,
};

function flat(seats: number): RaceState {
  const st = createRace({ track: FLAT, seats, seed: 1 });
  for (let i = 0; i < COUNTDOWN_TICKS; i++) step(st, []);
  for (const x of st.seals) place(st, x.seat, 1000 + x.seat * 50_000, 0, 0); // far apart
  return st;
}

function run(st: RaceState, ticks: number, inputs: (st: RaceState) => InputEvent[] = () => []): void {
  for (let i = 0; i < ticks; i++) step(st, inputs(st));
}

test('link: Shift with a seal up to 5 m ahead within one lane links; it tucks into the lead lane without a bump', () => {
  const st = flat(2);
  place(st, 1, 104_000, 2, 280); // leader
  place(st, 0, 100_000, 1, 280); // follower, 4 m behind, one lane over
  assert.equal(seal(st, 0).trainState, 'none');
  step(st, []);
  assert.equal(seal(st, 0).trainState, 'ready', 'a seal in range ahead, Shift not held');
  step(st, [act(st, 0, 'train-on')]);
  assert.equal(seal(st, 0).trainWith, 1);
  assert.ok(st.events.some((e) => e.type === 'train-link' && e.seat === 0 && e.leader === 1));
  assert.equal(seal(st, 0).trainState, 'linking');
  let bumps = 0;
  let ticks = 0;
  while (seal(st, 0).trainState !== 'linked') {
    step(st, []);
    bumps += st.events.filter((e) => e.type === 'bump').length;
    assert.ok(++ticks < 60, 'tucks in within a second');
  }
  assert.ok(ticks >= RULES.TRAIN_FOLLOW_DELAY, 'after the follow delay');
  assert.equal(seal(st, 0).lane, 2);
  assert.equal(seal(st, 0).laneT, FP);
  assert.equal(bumps, 0);
});

test('no link: too far, two lanes away, behind, or another route', () => {
  for (const [s1, l1] of [
    [100_000 + RULES.TRAIN_RANGE + 200, 2],
    [103_000, 4],
    [98_000, 2],
  ] as const) {
    const st = flat(2);
    place(st, 0, 100_000, 2, 280);
    place(st, 1, s1, l1, 280);
    run(st, 5, (x) => [act(x, 0, 'train-on')]);
    assert.equal(seal(st, 0).trainWith, -1, `leader at ${s1} lane ${l1}`);
    assert.equal(seal(st, 0).trainState, 'none');
  }
});

test('latch: follows the leader’s lane change after the delay, holds to 6 m, breaks beyond, on a stun and on release', () => {
  const st = flat(2);
  place(st, 1, 103_000, 2, 280);
  place(st, 0, 100_000, 2, 280);
  run(st, 30, (x) => (x.tick % 2 === 0 ? [act(x, 0, 'train-on')] : []));
  assert.equal(seal(st, 0).trainState, 'linked');
  // Leader moves right: the follower follows TRAIN_FOLLOW_DELAY later.
  step(st, [act(st, 1, 'right')]);
  let ticks = 0;
  while (seal(st, 0).lane !== 3) {
    step(st, []);
    assert.equal(seal(st, 0).trainWith, 1, 'the link holds through the change');
    assert.ok(++ticks < 60);
  }
  assert.ok(ticks >= RULES.TRAIN_FOLLOW_DELAY);
  // Pull the leader away: past TRAIN_HOLD_RANGE the link breaks.
  const far = cloneRace(st);
  seal(far, 1).s = seal(far, 0).s + RULES.TRAIN_HOLD_RANGE + 400;
  step(far, []);
  assert.equal(seal(far, 0).trainWith, -1);
  // A stunned leader breaks it.
  const hit = cloneRace(st);
  seal(hit, 1).stunTicks = 20;
  step(hit, []);
  assert.equal(seal(hit, 0).trainWith, -1);
  // Releasing Shift breaks it.
  step(st, [act(st, 0, 'train-off')]);
  assert.equal(seal(st, 0).trainWith, -1);
  assert.equal(seal(st, 0).trainTicks, 0);
});

test('reward: the follower beats a lone seal, the meter fills over 2 s, and it earns 1/15 charge per 1.5 s', () => {
  const st = flat(3);
  place(st, 1, 103_000, 2, 250); // leader
  place(st, 0, 100_000, 2, 250); // follower
  place(st, 2, 100_000, 4, 250); // control, far from both? same s, other lane: no draft, no link
  seal(st, 0).charges = 0;
  seal(st, 0).chargeProgress = 0;
  run(st, 1, (x) => [act(x, 0, 'train-on')]);
  run(st, RULES.TRAIN_RAMP_TICKS / 2);
  assert.ok(trainMeter(seal(st, 0)) > 400 && trainMeter(seal(st, 0)) < 600);
  run(st, RULES.TRAIN_RAMP_TICKS);
  assert.equal(trainMeter(seal(st, 0)), 1000);
  assert.ok(seal(st, 0).s > seal(st, 2).s, 'the follower is ahead of the lone seal');
  assert.ok(seal(st, 1).s > seal(st, 2).s + 3000, 'the leader is pulled too');
  const linked = seal(st, 0).trainTicks;
  assert.equal(seal(st, 0).chargeProgress, Math.trunc(linked / RULES.TRAIN_PART_TICKS));
});

test('a train never beats boosting: a 5 s boost covers more ground than 5 s fully linked', () => {
  const st = flat(3);
  place(st, 1, 103_000, 2, 300);
  place(st, 0, 100_000, 2, 300);
  place(st, 2, 100_000, 4, 300);
  run(st, RULES.TRAIN_RAMP_TICKS, (x) => (x.tick % 3 === 0 ? [act(x, 0, 'train-on')] : []));
  const a0 = seal(st, 0).s;
  const b0 = seal(st, 2).s;
  step(st, [act(st, 2, 'boost')]);
  run(st, RULES.BOOST_TICKS - 1);
  assert.ok(seal(st, 2).s - b0 > seal(st, 0).s - a0, `boost ${seal(st, 2).s - b0} vs train ${seal(st, 0).s - a0}`);
});

test('slingshot: release after 2 s linked bursts once, then cools down; an early release does not', () => {
  const st = flat(2);
  place(st, 1, 103_000, 2, 280);
  place(st, 0, 100_000, 2, 280);
  // Early release: no slingshot.
  run(st, RULES.TRAIN_SLING_MIN - 20, (x) => [act(x, 0, 'train-on')]);
  step(st, [act(st, 0, 'train-off')]);
  assert.ok(!st.events.some((e) => e.type === 'train-slingshot'));
  assert.equal(seal(st, 0).slingTicks, 0);
  // Full link, then release (after the relink cooldown from the early release).
  assert.equal(seal(st, 0).trainState, 'cooling');
  run(st, RULES.TRAIN_RELINK_COOLDOWN);
  place(st, 0, seal(st, 1).s - 3000, 2, seal(st, 1).v);
  run(st, RULES.TRAIN_SLING_MIN + 5, (x) => [act(x, 0, 'train-on')]);
  const v0 = seal(st, 0).v;
  step(st, [act(st, 0, 'train-off')]);
  assert.ok(st.events.some((e) => e.type === 'train-slingshot' && e.seat === 0));
  assert.equal(seal(st, 0).trainState, 'slingshot');
  run(st, RULES.SLING_TICKS - 1);
  assert.ok(seal(st, 0).v > v0 + 20, 'a real burst');
  assert.ok(seal(st, 0).v <= RULES.SLING_MAX_V + 1, 'below the boost cap');
  assert.ok(RULES.SLING_MAX_V < RULES.BOOST_MAX_V && RULES.SLING_MAX_V > RULES.MAX_V + RULES.DRAFT_MAX_BONUS);
  // Re-link (after the relink cooldown) and release inside the slingshot cooldown: no second burst.
  run(st, RULES.TRAIN_RELINK_COOLDOWN);
  assert.ok(RULES.TRAIN_RELINK_COOLDOWN + RULES.TRAIN_SLING_MIN + 10 < RULES.SLING_COOLDOWN, 'still inside the slingshot cooldown');
  place(st, 0, seal(st, 1).s - 3000, 2, seal(st, 1).v);
  run(st, RULES.TRAIN_SLING_MIN + 5, (x) => [act(x, 0, 'train-on')]);
  step(st, [act(st, 0, 'train-off')]);
  assert.ok(!st.events.some((e) => e.type === 'train-slingshot'));
});

test('trains of three: the third seal gets the chain bonus; hashState covers every train field', () => {
  const st = flat(3);
  place(st, 2, 106_000, 2, 280);
  place(st, 1, 103_000, 2, 280);
  place(st, 0, 100_000, 2, 280);
  run(st, 10, (x) => [act(x, 0, 'train-on'), act(x, 1, 'train-on')]);
  assert.equal(seal(st, 1).trainWith, 2);
  assert.equal(seal(st, 0).trainWith, 1);
  const base = hashState(st);
  for (const k of ['trainTicks', 'trainDelay', 'slingTicks', 'slingCooldown'] as const) {
    const c = cloneRace(st);
    seal(c, 0)[k] += 1;
    assert.notEqual(hashState(c), base, k);
  }
  const c = cloneRace(st);
  seal(c, 0).trainState = 'ready';
  assert.notEqual(hashState(c), base, 'trainState');
});

test('limits: a link lets go by itself after TRAIN_MAX_LINK (as a slingshot), then a relink cooldown; repeats behind the same leader pay less', () => {
  const st = flat(2);
  place(st, 1, 103_000, 2, 280);
  place(st, 0, 100_000, 2, 280);
  let slings = 0;
  let maxTicks = 0;
  let left = Infinity;
  for (let i = 0; i < RULES.TRAIN_MAX_LINK + 5; i++) {
    step(st, [act(st, 0, 'train-on')]);
    slings += st.events.filter((e) => e.type === 'train-slingshot').length;
    maxTicks = Math.max(maxTicks, seal(st, 0).trainTicks);
    if (seal(st, 0).trainWith >= 0) {
      assert.ok(seal(st, 0).trainMaxLeft < left, 'the link timer drains');
      left = seal(st, 0).trainMaxLeft;
    }
  }
  assert.equal(maxTicks, RULES.TRAIN_MAX_LINK, 'never longer than the max');
  assert.equal(slings, 1, 'the timeout fires the slingshot');
  assert.equal(seal(st, 0).trainWith, -1);
  assert.equal(seal(st, 0).trainState, 'slingshot');
  // Holding Shift does not relink during the cooldown.
  run(st, RULES.SLING_TICKS + 2, (x) => [act(x, 0, 'train-on')]);
  place(st, 0, seal(st, 1).s - 3000, 2, seal(st, 1).v);
  step(st, [act(st, 0, 'train-on')]);
  assert.equal(seal(st, 0).trainWith, -1);
  assert.equal(seal(st, 0).trainState, 'cooling');
  assert.ok(seal(st, 0).trainCooldown > 0);
  // After it: links again, behind the same leader as a repeat (reduced bonus).
  run(st, RULES.TRAIN_RELINK_COOLDOWN, (x) => {
    place(x, 0, seal(x, 1).s - 3000, 2, seal(x, 1).v);
    return [act(x, 0, 'train-on')];
  });
  assert.equal(seal(st, 0).trainWith, 1);
  assert.equal(seal(st, 0).trainRepeat, 1);
  assert.equal(RULES.TRAIN_REPEAT_PCT[1], 60);
  // A third time: 30 %, and a different leader resets it.
  step(st, [act(st, 0, 'train-off')]);
  run(st, RULES.TRAIN_RELINK_COOLDOWN + 2, (x) => {
    place(x, 0, seal(x, 1).s - 3000, 2, seal(x, 1).v);
    return [act(x, 0, 'train-on')];
  });
  assert.equal(seal(st, 0).trainRepeat, 2);
});
