/** cloneRace / copyRaceInto / raceSnapshot / restoreRace: rollback and network copies. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SEATS, botInputs, cloneRace, copyRaceInto, createRace, hashState, iceCanyon, glacierRun, raceSnapshot, restoreRace, step,
  type InputEvent, type RaceState, type TrackDef,
} from '../src/index.ts';

function botsStep(st: RaceState): void {
  const inp: InputEvent[] = [];
  for (let s = 0; s < st.seals.length; s++) inp.push(...botInputs(st, s));
  step(st, inp);
}

for (const track of [glacierRun, iceCanyon] as TrackDef[]) {
  test(`${track.id}: a clone steps to the same hashes and never touches the original`, () => {
    const a = createRace({ track, seats: SEATS, seed: 99 });
    for (let i = 0; i < 600; i++) botsStep(a);
    const before = hashState(a);
    const b = cloneRace(a);
    assert.equal(hashState(b), before);
    for (let i = 0; i < 300; i++) botsStep(b);
    assert.equal(hashState(a), before, 'original unchanged');
    for (let i = 0; i < 300; i++) botsStep(a);
    assert.equal(hashState(a), hashState(b));
  });

  test(`${track.id}: snapshot survives JSON and restores to the same race`, () => {
    const a = createRace({ track, seats: SEATS, seed: 5 });
    for (let i = 0; i < 900; i++) botsStep(a);
    const snap = JSON.parse(JSON.stringify(raceSnapshot(a)));
    const b = restoreRace(a.config, snap);
    assert.equal(hashState(b), hashState(a));
    while (a.phase !== 'finished') { botsStep(a); botsStep(b); }
    assert.equal(b.phase, 'finished');
    assert.equal(hashState(b), hashState(a));
    assert.deepEqual(b.order, a.order);
  });
}

test('copyRaceInto keeps identities and rolls back exactly', () => {
  const cfg = { track: glacierRun, seats: SEATS, seed: 11 };
  const live = createRace(cfg);
  for (let i = 0; i < 400; i++) botsStep(live);
  const saved = cloneRace(live);
  const sealRefs = live.seals.slice();
  const claimedRef = live.claimed;
  for (let i = 0; i < 200; i++) botsStep(live);
  copyRaceInto(live, saved);
  assert.equal(hashState(live), hashState(saved));
  assert.ok(live.seals.every((x, i) => x === sealRefs[i]), 'seal objects kept');
  assert.equal(live.claimed, claimedRef, 'claimed array kept');
  const ref = cloneRace(saved);
  for (let i = 0; i < 200; i++) { botsStep(live); botsStep(ref); }
  assert.equal(hashState(live), hashState(ref));
});

test('restoreRace refuses a snapshot of another seat count', () => {
  const a = createRace({ track: glacierRun, seats: 4, seed: 1 });
  assert.throws(() => restoreRace({ track: glacierRun, seats: 5, seed: 1 }, raceSnapshot(a)), RangeError);
});
