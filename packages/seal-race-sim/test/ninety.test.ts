/** The 90 s tracks: split checkpoints, fish respawn, and race length per driver profile. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COUNTDOWN_TICKS,
  RULES,
  SEATS,
  TICK_HZ,
  botInputs,
  checkpointsOf,
  cloneRace,
  createRace,
  expertInputs,
  glacierRun,
  hashState,
  iceCanyon,
  profileInputs,
  sealMainS,
  step,
  tracks,
  type DriverProfile,
  type InputEvent,
  type TrackDef,
} from '../src/index.ts';
import { parkAll, place, racing, seal } from './helpers.ts';

const raceSeconds = (tick: number): number => (tick + 1 - COUNTDOWN_TICKS) / TICK_HZ;

test('checkpoints: one per section boundary, increasing, on the main track', () => {
  for (const track of Object.values(tracks)) {
    const cps = checkpointsOf(track);
    assert.equal(cps.length, track.sections.length - 1);
    let a = 0;
    track.sections.slice(0, -1).forEach((sec, k) => {
      a += sec.length;
      assert.equal(cps[k], a);
    });
    assert.ok(Object.isFrozen(cps));
    assert.equal(checkpointsOf(track), cps, 'cached');
  }
});

test('splits: every seal records every checkpoint once, in order, before its finish (dives and shortcut too)', () => {
  for (const track of [glacierRun, iceCanyon] as TrackDef[]) {
    const st = createRace({ track, seats: SEATS, seed: 3 });
    const cps = checkpointsOf(track);
    const seen: number[][] = st.seals.map(() => []);
    for (const x of st.seals) assert.deepEqual(x.splits, cps.map(() => -1));
    while (st.phase !== 'finished') {
      const ins: InputEvent[] = [...expertInputs(st, 0)];
      for (let s = 1; s < SEATS; s++) ins.push(...botInputs(st, s));
      step(st, ins);
      for (const e of st.events) {
        if (e.type !== 'split') continue;
        const x = seal(st, e.seat);
        assert.equal(x.splits[e.checkpoint], e.tick);
        assert.ok(sealMainS(track, x) >= (cps[e.checkpoint] ?? 0));
        seen[e.seat]?.push(e.checkpoint);
      }
    }
    for (const x of st.seals) {
      assert.equal(x.checkpoint, cps.length);
      assert.deepEqual(seen[x.seat], cps.map((_, k) => k));
      for (let k = 1; k < x.splits.length; k++) assert.ok((x.splits[k] ?? -1) >= (x.splits[k - 1] ?? 0));
      assert.ok((x.splits[x.splits.length - 1] ?? Infinity) <= x.finishTick);
    }
  }
});

test('hashState covers checkpoint, splits and claimedAt; a clone owns its splits', () => {
  const st = racing(2);
  const base = hashState(st);
  const a = cloneRace(st);
  seal(a, 1).checkpoint += 1;
  assert.notEqual(hashState(a), base);
  const b = cloneRace(st);
  seal(b, 1).splits[0] = 5;
  assert.notEqual(hashState(b), base);
  assert.equal(seal(st, 1).splits[0], -1, 'the clone did not share the array');
  const c = cloneRace(st);
  c.claimedAt[0] = 5;
  assert.notEqual(hashState(c), base);
});

test('fish respawn: a taken fish comes back after FISH_RESPAWN_TICKS and pays the next seal; never twice inside the window', () => {
  const fish = glacierRun.items.find((i) => i.kind === 'fish');
  assert.ok(fish);
  const lane = fish.lanes[0] ?? 0;
  const st = racing(2);
  parkAll(st);
  place(st, 0, fish.s - 100, lane, 300);
  step(st, []);
  assert.equal(st.claimed[fish.id], 0);
  const at = st.claimedAt[fish.id] ?? -1;
  assert.ok(at >= 0);
  // A second seal through the same fish inside the window: nothing.
  place(st, 1, fish.s - 100, lane, 300);
  step(st, []);
  assert.equal(seal(st, 1).fish, 0);
  assert.equal(st.claimed[fish.id], 0);
  while (st.tick - at < RULES.FISH_RESPAWN_TICKS) step(st, []);
  step(st, []);
  assert.equal(st.claimed[fish.id], -1, 'back');
  assert.equal(st.claimedAt[fish.id], -1);
  place(st, 1, fish.s - 100, lane, 300);
  step(st, []);
  assert.equal(st.claimed[fish.id], 1);
  assert.equal(seal(st, 1).fish, 1);
});

/** Race time of a profile driving seat 0 in a full field. */
function profileTime(track: TrackDef, seed: number, profile: DriverProfile): number {
  const st = createRace({ track, seats: SEATS, seed });
  while (st.phase !== 'finished') {
    const ins: InputEvent[] = [...profileInputs(st, 0, profile)];
    for (let s = 1; s < SEATS; s++) ins.push(...botInputs(st, s));
    step(st, ins);
  }
  return raceSeconds(seal(st, 0).finishTick);
}

test('race length: skilled ~78-84 s, average 86-97 s, slow 96-112 s on both tracks (3 seeds; pnpm race-length for the full table)', () => {
  for (const track of [glacierRun, iceCanyon] as TrackDef[]) {
    const med = (profile: DriverProfile): number => {
      const ts = [1, 2, 3].map((seed) => profileTime(track, seed, profile)).sort((a, b) => a - b);
      return ts[1] ?? NaN;
    };
    const skilled = med('skilled');
    const average = med('average');
    const slow = med('slow');
    assert.ok(skilled >= 78 && skilled <= 84, `${track.id} skilled ${skilled}`);
    assert.ok(average >= 86 && average <= 97, `${track.id} average ${average}`);
    assert.ok(slow >= 96 && slow <= 112, `${track.id} slow ${slow}`);
    assert.ok(skilled < average && average < slow);
  }
});
