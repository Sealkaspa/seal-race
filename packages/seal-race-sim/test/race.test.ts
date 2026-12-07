import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_ORDER,
  BOT_LABEL,
  BOTS_ARE_TEST_ONLY,
  COUNTDOWN_TICKS,
  FP,
  LANES,
  RULES,
  SEATS,
  CHARGES_START,
  TICK_HZ,
  botInputs,
  createRace,
  expertInputs,
  glacierRun,
  hashState,
  moverLaneX,
  replay,
  step,
  type InputEvent,
} from '../src/index.ts';
import { act, botRace, parkAll, place, prng, racing, seal } from './helpers.ts';

const raceSeconds = (finishTick: number): number => (finishTick + 1 - COUNTDOWN_TICKS) / TICK_HZ;

test('countdown is 3-2-1 (3 s)', () => {
  assert.equal(COUNTDOWN_TICKS, 3 * TICK_HZ);
});

test('countdown: inputs ignored, then racing with a start event', () => {
  const st = createRace({ track: glacierRun, seats: 2, seed: 1 });
  const s0 = seal(st, 0).s;
  for (let i = 0; i < COUNTDOWN_TICKS - 1; i++) {
    step(st, [act(st, 0, 'boost'), act(st, 0, 'left')]);
    assert.equal(st.phase, 'countdown');
    assert.equal(seal(st, 0).anim, 'ready');
  }
  assert.equal(seal(st, 0).s, s0);
  assert.equal(seal(st, 0).charges, CHARGES_START);
  assert.equal(seal(st, 0).chargeProgress, 0);
  assert.equal(seal(st, 0).boostTicksLeft, 0);
  step(st, []);
  assert.equal(st.phase, 'racing');
  assert.deepEqual(st.events, [{ type: 'start', tick: COUNTDOWN_TICKS }]);
});

test('a clean solo run finishes in the 78..82 s window (90 s tracks)', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const st = createRace({ track: glacierRun, seats: 1, seed });
    let hits = 0;
    while (st.phase !== 'finished') {
      step(st, expertInputs(st, 0));
      for (const e of st.events) if (e.type === 'hit') hits++;
    }
    const t = raceSeconds(seal(st, 0).finishTick);
    assert.equal(hits, 0, `seed ${seed}: clean run`);
    assert.ok(t >= 78 && t <= 82, `seed ${seed}: ${t} s`);
    assert.equal(seal(st, 0).anim, 'victory');
  }
});

test('a seal doing nothing still finishes (slower, it hits things)', () => {
  const { state } = replay({ track: glacierRun, seats: 1, seed: 1 }, []);
  assert.equal(state.phase, 'finished');
  const t = raceSeconds(seal(state, 0).finishTick);
  assert.ok(t > 95 && t < RULES.HARD_CAP_TICKS / TICK_HZ, `${t} s`);
});

test('boost: spends one charge for 5 s; refused at 0 charges; a re-press while boosting is ignored', () => {
  assert.equal(RULES.BOOST_TICKS, 5 * TICK_HZ);
  assert.equal(RULES.CHARGES_MAX, 3);
  const st = racing(1);
  const x = seal(st, 0);
  x.charges = 0;
  step(st, [act(st, 0, 'boost')]);
  assert.equal(x.boostTicksLeft, 0);
  assert.equal(x.charges, 0);
  assert.ok(!st.events.some((e) => e.type === 'boost'));

  x.charges = 2;
  step(st, [act(st, 0, 'boost')]);
  assert.equal(x.charges, 1);
  assert.equal(x.boostTicksTotal, RULES.BOOST_TICKS);
  assert.equal(x.boostTicksLeft, RULES.BOOST_TICKS - 1);
  assert.equal(x.boostTicks, x.boostTicksLeft, 'deprecated mirror');
  assert.equal(x.anim, 'boost');
  assert.ok(st.events.some((e) => e.type === 'boost' && e.seat === 0));

  // Re-press while boosting: nothing spent, nothing queued, the boost is not extended.
  step(st, [act(st, 0, 'boost')]);
  assert.equal(x.charges, 1);
  assert.equal(x.boostTicksLeft, RULES.BOOST_TICKS - 2);
  assert.ok(!st.events.some((e) => e.type === 'boost'));
  parkAll(st);
  place(st, 0, 1000, 0, 200);
  for (let i = 0; i < RULES.BOOST_TICKS - 2; i++) step(st, []);
  assert.equal(x.boostTicksLeft, 0);
  assert.equal(x.boostTicksTotal, 0);
  assert.equal(x.charges, 1, 'the queued press never fired');
});

test('golden fish: CHARGE_PARTS make a charge; at 3 charges the fish still counts but the charge is lost', () => {
  const fishItem = glacierRun.items.find((i) => i.kind === 'fish');
  assert.ok(fishItem);
  const lane = fishItem.lanes[0] ?? 0;
  const take = (charges: number, progress: number): { charges: number; progress: number; fish: number } => {
    const st = racing(1);
    parkAll(st);
    place(st, 0, fishItem.s - 100, lane, 300);
    seal(st, 0).charges = charges;
    seal(st, 0).chargeProgress = progress;
    step(st, []);
    return { charges: seal(st, 0).charges, progress: seal(st, 0).chargeProgress, fish: seal(st, 0).fish };
  };
  const P = RULES.CHARGE_PARTS;
  assert.equal(P, 15);
  assert.equal(RULES.FISH_PARTS, 1);
  assert.deepEqual(take(0, 0), { charges: 0, progress: 1, fish: 1 });
  assert.deepEqual(take(0, 1), { charges: 0, progress: 2, fish: 1 });
  assert.deepEqual(take(0, P - 1), { charges: 1, progress: 0, fish: 1 });
  assert.deepEqual(take(2, P - 1), { charges: 3, progress: 0, fish: 1 });
  assert.deepEqual(take(3, 0), { charges: 3, progress: 0, fish: 1 });
});

test('teal fish: a full charge plus a short free boost that never shortens a running one', () => {
  const teal = glacierRun.items.find((i) => i.kind === 'teal-fish');
  assert.ok(teal);
  const lane = teal.lanes[0] ?? 0;
  const run = (left: number, total: number, charges: number): ReturnType<typeof seal> => {
    const st = racing(1);
    parkAll(st);
    place(st, 0, teal.s - 100, lane, 300);
    const x = seal(st, 0);
    x.charges = charges;
    x.boostTicksLeft = left;
    x.boostTicksTotal = total;
    step(st, []);
    return x;
  };
  const a = run(0, 0, 0);
  assert.equal(a.charges, 1);
  assert.equal(a.boostTicksLeft, RULES.TEAL_BOOST_TICKS);
  assert.equal(a.boostTicksTotal, RULES.TEAL_BOOST_TICKS);
  const b = run(200, RULES.BOOST_TICKS, 1);
  assert.equal(b.charges, 2);
  assert.equal(b.boostTicksLeft, 199, 'a running 5 s boost is left alone');
  assert.equal(b.boostTicksTotal, RULES.BOOST_TICKS);
  const c = run(10, RULES.BOOST_TICKS, 3);
  assert.equal(c.charges, 3, 'capped');
  assert.equal(c.boostTicksLeft, RULES.TEAL_BOOST_TICKS);
  assert.equal(c.boostTicksTotal, RULES.BOOST_TICKS);
});

test('fish: a double claim is impossible, the canonical winner takes it', () => {
  const fishItem = glacierRun.items.find((i) => i.kind === 'fish');
  assert.ok(fishItem);
  const lane = fishItem.lanes[0] ?? 0;

  // Same position, same speed, same tick: lower seat wins.
  const st = racing(3);
  parkAll(st);
  place(st, 1, fishItem.s - 100, lane, 300);
  place(st, 2, fishItem.s - 100, lane, 300);
  seal(st, 1).charges = 1;
  seal(st, 2).charges = 1;
  step(st, []);
  assert.equal(st.claimed[fishItem.id], 1);
  assert.equal(seal(st, 1).fish, 1);
  assert.equal(seal(st, 2).fish, 0);
  assert.equal(seal(st, 1).chargeProgress, 1);
  assert.equal(seal(st, 2).chargeProgress, 0);
  assert.equal(st.events.filter((e) => e.type === 'fish').length, 1);

  // The one that actually got there first in the tick wins, whatever its seat.
  const st2 = racing(3);
  parkAll(st2);
  place(st2, 1, fishItem.s - 100, lane, 300);
  place(st2, 2, fishItem.s - 50, lane, 300);
  step(st2, []);
  assert.equal(st2.claimed[fishItem.id], 2);

  // And it never pays twice later.
  for (let i = 0; i < 30; i++) step(st2, []);
  assert.equal(seal(st2, 1).fish + seal(st2, 2).fish, 1);
});

test('bump: the mover shoves the seal alongside one lane further and slows it', () => {
  const st = racing(2);
  parkAll(st);
  place(st, 0, 20000, 1, 300);
  place(st, 1, 20500, 2, 300);
  step(st, [act(st, 0, 'right')]);
  const bump = st.events.find((e) => e.type === 'bump');
  assert.deepEqual(bump, { type: 'bump', tick: st.tick - 1, by: 0, target: 1 });
  assert.equal(seal(st, 0).lane, 2);
  assert.equal(seal(st, 1).lane, 3);
  assert.equal(seal(st, 1).laneFrom, 2);
  assert.ok(seal(st, 1).v < seal(st, 0).v, 'target slowed');
  assert.equal(seal(st, 0).anim, 'bump');
  assert.equal(seal(st, 1).anim, 'bump');

  // Far apart (beyond the bump range): no bump.
  const st2 = racing(2);
  parkAll(st2);
  place(st2, 0, 20000, 1, 300);
  place(st2, 1, 20000 + RULES.BUMP_RANGE + 10, 2, 300);
  step(st2, [act(st2, 0, 'right')]);
  assert.ok(!st2.events.some((e) => e.type === 'bump'));
  assert.equal(seal(st2, 1).lane, 2);
});

test('bump at the wall: the target cannot move over, it is just slowed harder', () => {
  const st = racing(2);
  parkAll(st);
  place(st, 0, 20000, 3, 300);
  place(st, 1, 20000, 4, 300);
  step(st, [act(st, 0, 'right')]);
  assert.ok(st.events.some((e) => e.type === 'bump'));
  assert.equal(seal(st, 1).lane, 4);
  assert.ok(seal(st, 1).v <= Math.trunc((300 * RULES.BUMP_WALL_SLOW_PCT) / 100) + 2);
});

test('same-tick mutual bump is resolved by seat order', () => {
  // Seat 0 in lane 1 goes right, seat 1 in lane 2 goes left, same tick.
  const st = racing(2);
  parkAll(st);
  place(st, 0, 20000, 1, 300);
  place(st, 1, 20000, 2, 300);
  step(st, [act(st, 1, 'left'), act(st, 0, 'right')]); // order given does not matter
  const bumps = st.events.filter((e) => e.type === 'bump');
  assert.equal(bumps.length, 1);
  assert.deepEqual(bumps[0], { type: 'bump', tick: st.tick - 1, by: 0, target: 1 });
  assert.equal(seal(st, 0).lane, 2);
  assert.equal(seal(st, 1).lane, 3);

  // Mirror image: seat 0 on the right, the lower seat still wins.
  const st2 = racing(2);
  parkAll(st2);
  place(st2, 0, 20000, 2, 300);
  place(st2, 1, 20000, 1, 300);
  step(st2, [act(st2, 0, 'left'), act(st2, 1, 'right')]);
  const b2 = st2.events.filter((e) => e.type === 'bump');
  assert.equal(b2.length, 1);
  assert.equal(b2[0]?.type === 'bump' ? b2[0].by : -1, 0);
  assert.equal(seal(st2, 0).lane, 1);
  assert.equal(seal(st2, 1).lane, 0);
});

test('obstacle hit stuns, cuts speed, spins, and blocks lane changes', () => {
  const block = glacierRun.items.find((i) => i.kind === 'ice-block');
  assert.ok(block);
  const lane = block.lanes[0] ?? 0;
  const st = racing(1);
  place(st, 0, block.s - 100, lane, 300);
  seal(st, 0).boostTicksLeft = 200;
  seal(st, 0).boostTicksTotal = RULES.BOOST_TICKS;
  step(st, []);
  const x = seal(st, 0);
  assert.ok(st.events.some((e) => e.type === 'hit' && e.item === block.id));
  assert.equal(x.stunTicks, RULES.STUN_TICKS);
  assert.ok(x.v < 300 / 2);
  assert.equal(x.boostTicksLeft, 0, 'a hit ends the boost');
  assert.equal(x.boostTicksTotal, 0);
  assert.equal(x.anim, 'spin');
  const l = x.lane;
  step(st, [act(st, 0, lane === 0 ? 'right' : 'left')]);
  assert.equal(x.lane, l, 'no lane change while stunned');
  for (let i = 0; i < RULES.STUN_TICKS; i++) step(st, []);
  assert.equal(x.stunTicks, 0);
  assert.equal(x.anim, 'slide');
});

test('ramp (mega ramps only): airborne, a small speed bonus, flies over what is behind it', () => {
  const ramp = glacierRun.items.find((i) => i.kind === 'mega-ramp');
  assert.ok(ramp);
  const st = racing(1);
  place(st, 0, ramp.s - 100, ramp.lanes[0] ?? 0, 300);
  step(st, []);
  assert.ok(st.events.some((e) => e.type === 'ramp'));
  assert.ok(seal(st, 0).airTicks > 0);
  let hits = 0;
  for (let i = 0; i < RULES.MEGA_AIR_TICKS; i++) {
    step(st, [act(st, 0, 'left')]); // in the air 'left' is a trick (a clean 3-trick combo here), never a lane change
    hits += st.events.filter((e) => e.type === 'hit').length;
  }
  assert.equal(hits, 0);
  assert.equal(seal(st, 0).lane, ramp.lanes[0], 'no steering in the air');
});

test('mirror ice: slick, and a lane change is delayed and slower, not blocked', () => {
  const ice = glacierRun.items.find((i) => i.kind === 'mirror-ice');
  assert.ok(ice);
  const lane = ice.lanes[0] ?? 0;
  const dir = lane < LANES - 1 ? 'right' : 'left';
  const st = racing(1);
  parkAll(st);
  place(st, 0, ice.s - 100, lane, 300);
  step(st, []);
  const x = seal(st, 0);
  assert.equal(x.slickTicks, RULES.SLICK_TICKS);
  step(st, [act(st, 0, dir)]);
  assert.equal(x.lane, lane, 'not yet: sliding out');
  assert.equal(x.steerDelay, RULES.SLICK_STEER_DELAY - 1);
  step(st, [act(st, 0, dir === 'right' ? 'left' : 'right')]); // a second press is ignored
  let ticks = 2;
  while (x.lane === lane) {
    step(st, []);
    ticks++;
    assert.ok(ticks < 40);
  }
  assert.equal(x.lane, lane + (dir === 'right' ? 1 : -1), 'one lane, the first direction pressed');
  const startTick = st.tick;
  while (x.laneT < FP) step(st, []);
  assert.equal(st.tick - startTick, Math.ceil(FP / RULES.SLICK_LANE_STEP), 'slower change on the ice');
  assert.ok(Math.ceil(FP / RULES.SLICK_LANE_STEP) >= 2 * Math.ceil(FP / RULES.LANE_STEP));
  assert.equal(x.queuedDir, 0);

  // Speed carries further on the ice (lower drag) than off it.
  const a = racing(1);
  const b = racing(1);
  parkAll(a);
  parkAll(b);
  place(a, 0, 20000, 2, 360);
  place(b, 0, 20000, 2, 360);
  seal(a, 0).slickTicks = RULES.SLICK_TICKS;
  for (let i = 0; i < 20; i++) {
    step(a, []);
    step(b, []);
  }
  assert.ok(seal(a, 0).v > seal(b, 0).v);
});

test('rolling snowball: movers follow the tick schedule; a hit needs the ball where the seal is', () => {
  const roller = glacierRun.items.find((i) => i.roll !== undefined);
  assert.ok(roller?.roll);
  const st = createRace({ track: glacierRun, seats: 1, seed: 3 });
  assert.deepEqual(
    st.movers.map((m) => m.item),
    glacierRun.items.filter((i) => i.roll !== undefined).map((i) => i.id),
  );
  const seen = new Set<number>();
  for (let i = 0; i < roller.roll.period; i++) {
    const m = st.movers[0];
    assert.ok(m);
    assert.equal(m.laneX, moverLaneX(roller, st.tick));
    assert.equal(m.s, roller.s);
    assert.ok(Number.isSafeInteger(m.laneX));
    assert.ok(m.laneX >= Math.min(roller.roll.fromLane, roller.roll.toLane) * FP);
    assert.ok(m.laneX <= Math.max(roller.roll.fromLane, roller.roll.toLane) * FP);
    seen.add(m.laneX);
    step(st, []);
  }
  assert.ok(seen.size > 10, 'it actually moves');
  assert.equal(moverLaneX(roller, 0), moverLaneX(roller, roller.roll.period), 'periodic');

  // Find a tick when the ball sits on a lane centre, then cross it there and beside it.
  const r = racing(2);
  parkAll(r);
  while (moverLaneX(roller, r.tick) % FP !== 0) step(r, []);
  const ballLane = moverLaneX(roller, r.tick) / FP;
  const clearLane = ballLane >= 2 ? ballLane - 2 : ballLane + 2;
  place(r, 0, roller.s - 100, ballLane, 300);
  place(r, 1, roller.s - 100, clearLane, 300);
  step(r, []);
  assert.ok(r.events.some((e) => e.type === 'hit' && e.seat === 0 && e.item === roller.id), 'hit where the ball is');
  assert.ok(!r.events.some((e) => e.type === 'hit' && e.seat === 1), 'missed where it is not');
  assert.equal(seal(r, 0).stunTicks, RULES.STUN_TICKS);
});

test('a seal that was just bumped cannot be bumped again until its bump anim ends', () => {
  const st = racing(3);
  parkAll(st);
  place(st, 0, 20000, 1, 300);
  place(st, 1, 20000, 2, 300);
  place(st, 2, 20000, 4, 300);
  step(st, [act(st, 0, 'right')]); // 0 shoves 1 into lane 3
  assert.equal(seal(st, 1).lane, 3);
  step(st, [act(st, 2, 'left')]); // 2 moves into lane 3 beside 1: no second bump
  assert.ok(!st.events.some((e) => e.type === 'bump'));
  assert.equal(seal(st, 2).lane, 3);
});

test('bots are test only and say so', () => {
  assert.equal(BOTS_ARE_TEST_ONLY, true);
  assert.equal(BOT_LABEL, 'TEST BOT');
});

test('balance: a clean expert vs SEATS - 1 (9) bots podiums in >= 80 % of seeds 1..20, bots stay close', () => {
  let podiums = 0;
  const gaps: number[] = [];
  for (let seed = 1; seed <= 20; seed++) {
    const st = createRace({ track: glacierRun, seats: SEATS, seed });
    while (st.phase !== 'finished') {
      const ins: InputEvent[] = [...expertInputs(st, 0)];
      for (let s = 1; s < SEATS; s++) ins.push(...botInputs(st, s));
      step(st, ins);
    }
    if (st.order.indexOf(0) < 3) podiums++;
    const me = raceSeconds(seal(st, 0).finishTick);
    const bestBot = Math.min(...st.seals.slice(1).map((x) => raceSeconds(x.finishTick)));
    gaps.push(bestBot - me);
  }
  gaps.sort((a, b) => a - b);
  const median = ((gaps[9] ?? 0) + (gaps[10] ?? 0)) / 2;
  assert.ok(podiums >= 16, `expert podiums ${podiums}/20`);
  assert.ok(median <= 3, `median best-bot gap ${median} s`);
  assert.ok(median > 0.5, `bots should not be beaten by a mile or win: ${median} s`);
});

test('lane out of range is refused; a lane change takes ~200 ms; one change can be queued', () => {
  const st = racing(1);
  parkAll(st);
  place(st, 0, 5000, 0, 200);
  step(st, [act(st, 0, 'left')]);
  assert.equal(seal(st, 0).lane, 0);
  assert.equal(seal(st, 0).laneT, FP);
  place(st, 0, 5000, LANES - 1, 200);
  step(st, [act(st, 0, 'right')]);
  assert.equal(seal(st, 0).lane, LANES - 1);

  place(st, 0, 5000, 2, 200);
  step(st, [act(st, 0, 'left')]);
  assert.equal(seal(st, 0).lane, 1);
  step(st, [act(st, 0, 'left')]); // queued
  step(st, [act(st, 0, 'left')]); // ignored: one queued at most
  let ticks = 3;
  while (seal(st, 0).lane !== 0) {
    step(st, []);
    ticks++;
    assert.ok(ticks < 40);
  }
  while (seal(st, 0).laneT < FP) step(st, []);
  assert.equal(seal(st, 0).lane, 0);
  assert.equal(Math.ceil(FP / RULES.LANE_STEP), 12);
});

test('all-bot race (SEATS = 10): finishes with 10 distinct places, close but spread', () => {
  const { st } = botRace(SEATS, 42);
  assert.equal(st.phase, 'finished');
  assert.equal(st.order.length, SEATS);
  assert.equal(new Set(st.order).size, SEATS);
  const times = st.order.map((s) => raceSeconds(seal(st, s).finishTick));
  for (const s of st.order) assert.ok(seal(st, s).finishTick >= 0, `seat ${s} finished`);
  for (let i = 1; i < times.length; i++) assert.ok((times[i] ?? 0) >= (times[i - 1] ?? 0));
  const first = times[0] ?? 0;
  const last = times[times.length - 1] ?? 0;
  assert.ok(first >= 29, `winning bot ${first} s should be beatable`);
  assert.ok(last - first < 12, `spread ${last - first} s`);
  assert.ok(last - first > 1, 'not identical');
});

test('determinism: same config + inputs twice gives the same hash; replay = live', () => {
  const a = botRace(SEATS, 99);
  const b = botRace(SEATS, 99);
  assert.equal(hashState(a.st), hashState(b.st));
  const r = replay(a.st.config, a.log);
  assert.equal(r.hash, hashState(a.st));
  assert.deepEqual(r.state.order, a.st.order);
  // Shuffled log order inside a tick does not matter (canonical sort).
  const shuffled = [...a.log].reverse();
  assert.equal(replay(a.st.config, shuffled).hash, hashState(a.st));
});

test('hashState covers the charge fields', () => {
  const base = hashState(racing(2));
  for (const k of ['charges', 'chargeProgress', 'boostTicksLeft', 'boostTicksTotal'] as const) {
    const st = racing(2);
    seal(st, 1)[k] += 1;
    assert.notEqual(hashState(st), base, k);
  }
});

test('different seed gives a different race', () => {
  const a = botRace(SEATS, 1);
  const b = botRace(SEATS, 2);
  assert.notEqual(hashState(a.st), hashState(b.st));
  assert.notDeepEqual(a.st.order, b.st.order);
});

test('hard cap ends a stuck race and ranks the unfinished by distance', () => {
  const st = racing(3);
  // Nobody can move: speed pinned to 0 each tick by a stun that never ends.
  for (let i = 0; i < RULES.HARD_CAP_TICKS + 5 && st.phase !== 'finished'; i++) {
    for (const x of st.seals) {
      x.stunTicks = 10;
      x.v = 0;
    }
    seal(st, 2).s += 1;
    step(st, []);
  }
  assert.equal(st.phase, 'finished');
  assert.equal(st.tick, COUNTDOWN_TICKS + RULES.HARD_CAP_TICKS);
  assert.equal(st.order.length, 3);
  assert.equal(st.order[0], 2);
});

test('fuzz: random inputs never break the invariants', () => {
  const rnd = prng(0xc0ffee);
  for (let race = 0; race < 12; race++) {
    const seats = 1 + (rnd() % SEATS);
    const st = createRace({ track: glacierRun, seats, seed: rnd() });
    const log: InputEvent[] = [];
    let guard = 0;
    while (st.phase !== 'finished') {
      const ins: InputEvent[] = [];
      const k = rnd() % 6;
      for (let i = 0; i < k; i++) {
        ins.push({ tick: st.tick, seat: rnd() % (seats + 1), action: ACTION_ORDER[rnd() % ACTION_ORDER.length] ?? 'left' });
      }
      log.push(...ins);
      step(st, ins);
      for (const x of st.seals) {
        for (const [k2, v] of Object.entries(x)) {
          if (typeof v === 'number') assert.ok(Number.isSafeInteger(v), `${k2}=${v}`);
        }
        assert.ok(x.charges >= 0 && x.charges <= RULES.CHARGES_MAX);
        assert.ok(x.chargeProgress >= 0 && x.chargeProgress < RULES.CHARGE_PARTS);
        assert.ok(x.boostTicksLeft >= 0 && x.boostTicksLeft <= x.boostTicksTotal && x.boostTicksTotal <= RULES.BOOST_TICKS);
        assert.ok(x.lane >= 0 && x.lane < LANES && x.laneFrom >= 0 && x.laneFrom < LANES);
        assert.ok(x.laneT >= 0 && x.laneT <= FP);
        assert.ok(x.v >= 0 && x.vFrac >= 0 && x.vFrac < 1000);
        assert.ok(x.s <= glacierRun.length + glacierRun.runout);
      }
      assert.ok(++guard < COUNTDOWN_TICKS + RULES.HARD_CAP_TICKS + 2);
    }
    assert.equal(new Set(st.order).size, seats);
    assert.equal(replay(st.config, log).hash, hashState(st));
  }
});
