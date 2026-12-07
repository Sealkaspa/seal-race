/** Final sprint DAG storm. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COUNTDOWN_TICKS, RULES, SEATS, botInputs, createRace, glacierRun, hashState, iceCanyon, raceSnapshot, replay, restoreRace, sealMainS, step,
  type InputEvent, type RaceState, type TrackDef,
} from '../src/index.ts';
import { botRace, place, seal } from './helpers.ts';

const { branches: _b, ...plain } = glacierRun;
/** A long, even straight with nothing on it (L = 1,000 m). */
const FLAT: TrackDef = { ...plain, items: [], catchupFish: [], coins: [], sections: [{ ...glacierRun.sections[0]!, length: 1_000_000, slope: 600, flatStart: 0, flatEnd: 0 }], length: 1_000_000 };
function flat(seats: number): RaceState {
  const st = createRace({ track: FLAT, seats, seed: 3 });
  for (let i = 0; i < COUNTDOWN_TICKS; i++) step(st, []);
  return st;
}
const L = FLAT.length;

test('the storm fires once, the first tick the leader starts within STORM_DIST of the finish', () => {
  const st = flat(4);
  for (let s = 0; s < 4; s++) place(st, s, 200_000 - s * 20_000, s, 300);
  place(st, 0, L - RULES.STORM_DIST - 1, 0, 300);
  step(st, []);
  assert.equal(st.stormTick, -1, 'one mm short: no storm');
  const t = st.tick;
  step(st, []);
  assert.equal(st.stormTick, t, 'the next tick it fires');
  assert.equal(st.events.filter((e) => e.type === 'storm').length, 1);
  for (let i = 0; i < 300; i++) step(st, []);
  assert.equal(st.stormTick, t, 'never again');
});

test('grant: one charge to every racer in the back half; none to the front half; lost when full; none to finishers', () => {
  const st = flat(6);
  // places: seat 0 (leader), 1, 2 | back half: 3, 4, 5
  const s0 = L - RULES.STORM_DIST + 1000;
  [0, 10_000, 20_000, 60_000, 80_000, 120_000].forEach((g, seat) => place(st, seat, s0 - g, seat % 5, 300));
  for (const x of st.seals) { x.charges = 1; x.chargeProgress = 4; }
  seal(st, 4).charges = RULES.CHARGES_MAX; seal(st, 4).chargeProgress = 0;
  step(st, []);
  assert.ok(st.stormTick >= 0);
  assert.deepEqual(st.seals.map((x) => x.stormGrant), [0, 0, 0, 1, 2, 1]);
  assert.deepEqual(st.seals.map((x) => x.charges), [1, 1, 1, 2, RULES.CHARGES_MAX, 2]);
  assert.equal(seal(st, 3).chargeProgress, 4, 'the partial charge is kept');
  const ev = st.events.filter((e) => e.type === 'storm-charge');
  assert.deepEqual(ev.map((e) => [e.seat, e.kept]), [[3, true], [4, false], [5, true]]);
  // a seal that has finished gets nothing even when it is in the back half by distance (it is not)
  const f = flat(4);
  [0, 5_000, 70_000, 90_000].forEach((g, seat) => place(f, seat, L - RULES.STORM_DIST + 1000 - g, seat, 300));
  for (const x of f.seals) x.charges = 0;
  seal(f, 3).finishTick = 1; // finished earlier (artificial): never a receiver
  step(f, []);
  assert.equal(seal(f, 3).stormGrant, 0);
  assert.equal(seal(f, 2).stormGrant, 1);
});

test('the storm charge is spent first; its boost pushes while behind 1st and never carries the seal into 1st', () => {
  const st = flat(4);
  // leader seat 0 cruising, seat 3 (back half) 30 m behind with only the storm charge
  [0, 5_000, 25_000, 30_000].forEach((g, seat) => place(st, seat, L - RULES.STORM_DIST + 2000 - g, seat, 290));
  for (const x of st.seals) { x.charges = 0; x.chargeProgress = 0; }
  step(st, []);
  assert.equal(seal(st, 3).stormCharge, 1);
  assert.equal(seal(st, 3).charges, 1);
  step(st, [{ tick: st.tick, seat: 3, action: 'boost' }]);
  assert.equal(seal(st, 3).stormBoost, true);
  assert.equal(seal(st, 3).stormCharge, 0);
  let maxAhead = -Infinity;
  for (let i = 0; i < RULES.BOOST_TICKS + 30 && st.phase !== 'finished'; i++) {
    step(st, []);
    const me = sealMainS(FLAT, seal(st, 3));
    const best = Math.max(...[0, 1, 2].map((s) => sealMainS(FLAT, seal(st, s))));
    if (seal(st, 3).stormBoost) maxAhead = Math.max(maxAhead, me - best);
  }
  assert.ok(maxAhead > -5000, `it caught up (${maxAhead} mm)`);
  assert.ok(maxAhead < 1500, `never pulls clear into 1st on the storm boost (${maxAhead} mm)`);
});

test('a normal charge keeps its full boost (only the storm charge is limited)', () => {
  const st = flat(2);
  place(st, 0, 100_000, 0, 300);
  place(st, 1, 99_000, 1, 300);
  seal(st, 1).charges = 1;
  step(st, [{ tick: st.tick, seat: 1, action: 'boost' }]);
  assert.equal(seal(st, 1).stormBoost, false);
  for (let i = 0; i < 120; i++) step(st, []);
  assert.ok(sealMainS(FLAT, seal(st, 1)) > sealMainS(FLAT, seal(st, 0)) + 5000, 'a normal boost passes freely');
});

for (const track of [glacierRun, iceCanyon]) {
  test(`${track.id}: the storm fires about 75 s in, once; full races replay to the same hash; snapshots carry it`, () => {
    const times: number[] = [];
    for (const seed of [11, 12, 13]) {
      const { st, log } = botRace(SEATS, seed, track);
      assert.ok(st.stormTick >= 0);
      times.push((st.stormTick - COUNTDOWN_TICKS) / 60);
      assert.equal(replay(st.config, log).hash, hashState(st));
      assert.ok(st.seals.some((x) => x.stormGrant === 1), 'someone got the charge');
    }
    for (const t of times) assert.ok(t > 70 && t < 80, `storm at ${t} s`);
    // mid-storm snapshot round trip
    const st = createRace({ track, seats: SEATS, seed: 11 });
    const drive = (s: RaceState): void => { const ins: InputEvent[] = []; for (let k = 0; k < SEATS; k++) ins.push(...botInputs(s, k)); step(s, ins); };
    while (st.stormTick < 0) drive(st);
    for (let i = 0; i < 30; i++) drive(st);
    const back = restoreRace(st.config, JSON.parse(JSON.stringify(raceSnapshot(st))));
    assert.equal(hashState(back), hashState(st));
    for (let i = 0; i < 300; i++) { drive(st); drive(back); }
    assert.equal(hashState(back), hashState(st));
  });
}
