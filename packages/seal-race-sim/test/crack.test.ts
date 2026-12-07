/** The cracked ice wall: boost into it in its lane to smash through to a shorter passage. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COUNTDOWN_TICKS, createRace, glacierRun, iceCanyon, step, type RaceState, type TrackBranch, type TrackDef } from '../src/index.ts';
import { place, seal } from './helpers.ts';

const WALL: TrackBranch = { id: 1, kind: 'crack', fromS: 60_000, toS: 120_000, length: 30_000, lanes: [4], slope: 0, side: 1, depth: 0 };
function flat(): RaceState {
  const track: TrackDef = { ...glacierRun, items: [], catchupFish: [], coins: [], branches: [WALL], sections: [{ ...glacierRun.sections[0]!, length: 400_000, slope: 0, flatStart: 0, flatEnd: 0 }], length: 400_000 };
  const st = createRace({ track, seats: 3, seed: 3 });
  for (let i = 0; i < COUNTDOWN_TICKS; i++) step(st, []);
  return st;
}

test('the wall opens only to a seal in its lane that is boosting; the rest ride past with no penalty', () => {
  const st = flat();
  place(st, 0, 55_000, 4, 250); // in the lane, boosting
  place(st, 1, 55_000, 4, 250); // in the lane, no boost
  place(st, 2, 55_000, 3, 250); // next lane, boosting
  seal(st, 0).boostTicksLeft = 60;
  seal(st, 2).boostTicksLeft = 60;
  const took: number[] = [];
  for (let i = 0; i < 40; i++) {
    step(st, []);
    for (const e of st.events) if (e.type === 'shortcut' && e.enter) took.push(e.seat);
  }
  assert.deepEqual(took, [0]);
  assert.equal(seal(st, 0).route, 1);
  assert.equal(seal(st, 1).route, 0);
  assert.equal(seal(st, 1).stunTicks, 0, 'no penalty for riding past');
  // through the passage it comes out ahead of the seal that went the long way
  for (let i = 0; i < 400; i++) step(st, []);
  assert.equal(seal(st, 0).route, 0);
  assert.ok(seal(st, 0).s > seal(st, 1).s + 20_000, `ahead by ${seal(st, 0).s - seal(st, 1).s} mm`);
});

test('no track has a cracked wall for now (removed; the route kind stays in the engine)', () => {
  for (const t of [glacierRun, iceCanyon]) assert.equal((t.branches ?? []).filter((b) => b.kind === 'crack').length, 0, t.id);
});
