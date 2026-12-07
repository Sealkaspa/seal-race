/** Interaction pack: snowballs, targeted bumps, revenge marks, train streaks, "Thanks for the ride!". */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_ORDER,
  CHARGES_START,
  COUNTDOWN_TICKS,
  FP,
  RULES,
  cloneRace,
  createRace,
  glacierRun,
  hashState,
  iceCanyon,
  markOf,
  raceSnapshot,
  restoreRace,
  step,
  type InputEvent,
  type RaceState,
  type TrackDef,
  type TrackItem,
} from '../src/index.ts';
import { act, place, seal } from './helpers.ts';

const { branches: _b, ...plain } = glacierRun;
/** A long, even straight with optional items. */
function flatTrack(items: TrackItem[] = []): TrackDef {
  return { ...plain, items, sections: [{ ...glacierRun.sections[0]!, length: 900_000, slope: 600, flatStart: 0, flatEnd: 0 }], length: 900_000 };
}
function flat(seats: number, items: TrackItem[] = []): RaceState {
  const st = createRace({ track: flatTrack(items), seats, seed: 1 });
  for (let i = 0; i < COUNTDOWN_TICKS; i++) step(st, []);
  for (const x of st.seals) place(st, x.seat, 1000 + x.seat * 60_000, 0, 0);
  return st;
}
function run(st: RaceState, ticks: number, inputs: (st: RaceState) => InputEvent[] = () => []): void {
  for (let i = 0; i < ticks; i++) step(st, inputs(st));
}
const parts = (st: RaceState, seat: number): number => seal(st, seat).charges * RULES.CHARGE_PARTS + seal(st, seat).chargeProgress;

test("'throw' is the eighth action; both tracks carry a few snowball pickups", () => {
  assert.equal(ACTION_ORDER[7], 'throw');
  for (const track of [glacierRun, iceCanyon]) {
    const n = track.items.filter((i) => i.kind === 'snowball-pickup').length;
    assert.ok(n >= 6 && n <= 8, `${track.id}: ${n}`);
  }
});

test('snowball pickup: one held at most; a full hand leaves it for the next seal; it respawns later than fish', () => {
  const pick: TrackItem = { id: 0, kind: 'snowball-pickup', s: 100_000, lanes: [2] };
  const st = flat(2, [pick]);
  place(st, 0, 99_900, 2, 300);
  step(st, []);
  assert.equal(seal(st, 0).snowball, 1);
  assert.ok(st.events.some((e) => e.type === 'pickup' && e.seat === 0 && e.item === 0));
  assert.equal(st.claimed[0], 0);
  // Wait for it to come back, then cross again with a full hand: not taken.
  run(st, RULES.FISH_RESPAWN_TICKS + 5);
  assert.equal(st.claimed[0], 0, 'not back after a fish respawn time');
  run(st, RULES.PICKUP_RESPAWN_TICKS);
  assert.equal(st.claimed[0], -1, 'back');
  place(st, 0, 99_900, 2, 300);
  step(st, []);
  assert.equal(st.claimed[0], -1, 'a full hand cannot take it');
  place(st, 1, 99_900, 2, 300);
  step(st, []);
  assert.equal(st.claimed[0], 1);
  assert.equal(seal(st, 1).snowball, 1);
});

test('throw: hits the first seal in its lane ahead (0.4 s light stun, 60 % speed, boost paused); misses with nobody there', () => {
  const st = flat(3);
  place(st, 0, 100_000, 2, 300);
  place(st, 1, 110_000, 2, 300); // target, 10 m ahead in the lane
  place(st, 2, 115_000, 2, 300); // behind the target: never reached
  seal(st, 0).snowball = 1;
  seal(st, 1).boostTicksLeft = 200;
  seal(st, 1).boostTicksTotal = RULES.BOOST_TICKS;
  step(st, [act(st, 0, 'throw')]);
  const thrown = st.events.find((e) => e.type === 'throw');
  assert.ok(thrown && thrown.type === 'throw' && thrown.seat === 0);
  assert.equal(seal(st, 0).snowball, 0);
  assert.equal(st.snowballs.length, 1);
  let hit = false;
  for (let i = 0; i < RULES.THROW_TICKS + 2 && !hit; i++) {
    step(st, []);
    hit = st.events.some((e) => e.type === 'snow-hit' && e.seat === 0 && e.target === 1);
  }
  assert.ok(hit);
  assert.equal(seal(st, 1).stunTicks, RULES.SNOW_STUN_TICKS);
  assert.ok(seal(st, 1).boostTicksLeft > 0, 'the boost is paused, not lost');
  assert.equal(seal(st, 2).stunTicks, 0);
  assert.equal(st.snowballs.length, 0);

  // Nobody ahead: it falls after THROW_TICKS.
  const st2 = flat(1);
  place(st2, 0, 100_000, 2, 300);
  seal(st2, 0).snowball = 1;
  step(st2, [act(st2, 0, 'throw')]);
  let missed = 0;
  for (let i = 0; i < RULES.THROW_TICKS + 2; i++) {
    step(st2, []);
    if (st2.events.some((e) => e.type === 'snow-miss')) missed = i + 1;
  }
  assert.equal(missed, RULES.THROW_TICKS - 1, 'it flies THROW_TICKS, the throw tick included');
  // No snowball, no throw.
  step(st2, [act(st2, 0, 'throw')]);
  assert.ok(!st2.events.some((e) => e.type === 'throw'));
});

test('throw: drifts one lane toward the side being steered', () => {
  const st = flat(1);
  place(st, 0, 100_000, 2, 300);
  seal(st, 0).snowball = 1;
  step(st, [act(st, 0, 'right')]);
  step(st, [act(st, 0, 'throw')]);
  const p = st.snowballs[0];
  assert.ok(p && p.dLaneX > 0);
  run(st, RULES.THROW_TICKS - 2);
  assert.ok((st.snowballs[0]?.laneX ?? 0) >= 3 * FP - 100, 'about one lane over at the end');
});

test('targeted bump: catching a rival at its flank knocks 1/3 charge loose as a drop; guards against farming', () => {
  const setup = (bumperV: number, victimAhead: number, victimParts = 20): RaceState => {
    const st = flat(3);
    place(st, 0, 100_000, 1, bumperV);
    place(st, 1, 100_000 + victimAhead, 2, 280);
    seal(st, 1).charges = Math.trunc(victimParts / RULES.CHARGE_PARTS);
    seal(st, 1).chargeProgress = victimParts % RULES.CHARGE_PARTS;
    return st;
  };
  // A clean knock.
  const st = setup(300, 600);
  step(st, [act(st, 0, 'right')]);
  const knock = st.events.find((e) => e.type === 'bump-knock');
  assert.ok(knock && knock.type === 'bump-knock' && knock.by === 0 && knock.target === 1);
  assert.equal(parts(st, 1), 20 - RULES.KNOCK_PARTS);
  assert.equal(st.drops.length, 1);
  const d = st.drops[0]!;
  assert.equal(d.lane, seal(st, 1).lane, "in the victim's lane");
  assert.ok(d.s > seal(st, 1).s && d.parts === RULES.KNOCK_PARTS);
  assert.equal(seal(st, 0).knocks, 1);
  // A third seal crossing it takes it.
  place(st, 2, d.s - 200, d.lane, 300);
  seal(st, 2).charges = 0;
  seal(st, 2).chargeProgress = 0;
  const before = parts(st, 2);
  step(st, []);
  assert.ok(st.events.some((e) => e.type === 'drop-claim' && e.seat === 2));
  assert.equal(parts(st, 2), before + RULES.KNOCK_PARTS);
  assert.equal(st.drops.length, 0);
  // Not knocked: slower bumper, victim behind the nose, too few parts.
  for (const [v, ahead, p] of [[280, 600, 20], [300, -300, 20], [300, 600, RULES.KNOCK_PARTS - 1]] as const) {
    const s2 = setup(v, ahead, p);
    step(s2, [act(s2, 0, 'right')]);
    assert.ok(s2.events.some((e) => e.type === 'bump'), 'still a bump');
    assert.ok(!s2.events.some((e) => e.type === 'bump-knock'), `no knock (v ${v}, ahead ${ahead}, parts ${p})`);
  }
  // A drop nobody takes expires.
  const s3 = setup(300, 600);
  step(s3, [act(s3, 0, 'right')]);
  for (const x of s3.seals) x.v = 0;
  run(s3, RULES.DROP_TICKS + 1, (x) => { for (const y of x.seals) y.v = 0; return []; });
  assert.equal(s3.drops.length, 0);
  // Pair cooldown: an immediate second knock on the same rival does nothing.
  const s4 = setup(300, 600);
  step(s4, [act(s4, 0, 'right')]);
  run(s4, RULES.BUMP_ANIM_TICKS + 15);
  place(s4, 0, 200_000, 1, 300);
  place(s4, 1, 200_600, 2, 280);
  step(s4, [act(s4, 0, 'right')]);
  assert.ok(s4.events.some((e) => e.type === 'bump'));
  assert.ok(!s4.events.some((e) => e.type === 'bump-knock'), 'cooldown');
  // The cap per race.
  const s5 = setup(300, 600);
  seal(s5, 0).knocks = RULES.KNOCK_CAP;
  step(s5, [act(s5, 0, 'right')]);
  assert.ok(!s5.events.some((e) => e.type === 'bump-knock'), 'cap');
});

test('revenge mark: the last bumper is your mark for 15 s; bumping it back gives a mini-boost and clears it', () => {
  const st = flat(2);
  place(st, 0, 100_000, 1, 280);
  place(st, 1, 100_200, 2, 280);
  seal(st, 1).charges = 0;
  step(st, [act(st, 0, 'right')]); // 0 bumps 1 into lane 3
  assert.equal(markOf(st, 1), 0);
  assert.equal(seal(st, 1).markTicks, RULES.MARK_TICKS);
  run(st, RULES.BUMP_ANIM_TICKS + 15);
  // 1 bumps 0 back.
  place(st, 0, 150_000, 2, 280);
  place(st, 1, 150_100, 3, 280);
  step(st, [act(st, 1, 'left')]);
  assert.ok(st.events.some((e) => e.type === 'revenge' && e.seat === 1 && e.target === 0));
  assert.equal(seal(st, 1).mark, -1);
  assert.ok(seal(st, 1).boostTicksLeft >= RULES.REVENGE_BOOST_TICKS - 1);
  assert.equal(markOf(st, 0), 1, 'and now 0 marks 1');
  // A mark runs out.
  run(st, RULES.MARK_TICKS + 1);
  assert.equal(markOf(st, 0), -1);
});

test('train streak: every 5 s linked as a pair both earn a little (capped); thanks for the ride pays the leader', () => {
  const st = flat(2);
  place(st, 1, 103_000, 2, 280);
  place(st, 0, 100_000, 2, 280);
  for (const x of st.seals) { x.charges = 0; x.chargeProgress = 0; }
  let streaks = 0;
  run(st, RULES.STREAK_TICKS + 2, (x) => {
    streaks += x.events.filter((e) => e.type === 'train-streak').length;
    return [act(x, 0, 'train-on')];
  });
  assert.equal(streaks, 2, 'one event each');
  assert.equal(seal(st, 0).streakRewards, 1);
  assert.equal(seal(st, 1).streakRewards, 1);
  assert.equal(st.trainStreak[0 * 2 + 1], seal(st, 0).trainTicks);
  // Slingshot past the leader: thanks.
  const leaderParts = parts(st, 1);
  step(st, [act(st, 0, 'train-off')]);
  assert.ok(st.events.some((e) => e.type === 'train-slingshot'));
  let thanks = false;
  for (let i = 0; i < RULES.THANKS_TICKS && !thanks; i++) {
    step(st, []);
    thanks = st.events.some((e) => e.type === 'train-thanks' && e.seat === 0 && e.leader === 1);
  }
  assert.ok(thanks);
  assert.ok(parts(st, 1) >= leaderParts + RULES.THANKS_PARTS);
  // The cap.
  const c = cloneRace(st);
  seal(c, 0).streakRewards = RULES.STREAK_CAP;
  assert.equal(seal(c, 0).streakRewards, RULES.STREAK_CAP);
});

test('hash and snapshots carry the whole pack (drops, snowballs, marks, streaks, knock times)', () => {
  const st = flat(3);
  place(st, 0, 100_000, 1, 300);
  place(st, 1, 100_600, 2, 280);
  seal(st, 1).charges = CHARGES_START;
  seal(st, 0).snowball = 1;
  step(st, [act(st, 0, 'right'), act(st, 0, 'throw')]);
  assert.equal(st.drops.length, 1);
  assert.equal(st.snowballs.length, 1);
  const base = hashState(st);
  const at = cloneRace(st);
  const b = restoreRace(st.config, JSON.parse(JSON.stringify(raceSnapshot(st))));
  assert.equal(hashState(b), base);
  run(st, 30);
  run(b, 30);
  assert.equal(hashState(b), hashState(st));
  for (const mutate of [
    (x: RaceState) => { x.drops = []; },
    (x: RaceState) => { x.snowballs = []; },
    (x: RaceState) => { x.nextId += 1; },
    (x: RaceState) => { x.trainStreak[1] = 7; },
    (x: RaceState) => { x.knockAt[1] = 7; },
    (x: RaceState) => { seal(x, 2).mark = 0; },
    (x: RaceState) => { seal(x, 2).snowball = 1; },
    (x: RaceState) => { seal(x, 2).knocks = 1; },
    (x: RaceState) => { seal(x, 2).streakRewards = 1; },
  ]) {
    const c = cloneRace(at);
    mutate(c);
    assert.notEqual(hashState(c), base);
  }
});
