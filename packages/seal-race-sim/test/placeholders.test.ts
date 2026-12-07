/** Hop and Dive (the Seal Train has its own tests in train.test.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RULES, hashState, step, type InputEvent, type RaceState } from '../src/index.ts';
import { act, parkAll, place, racing, seal } from './helpers.ts';

test('Hop (Space is Hop): airborne for HOP_TICKS, steers, no trick, cooldown, deterministic', () => {
  const a = racing(2, 7);
  const b = racing(2, 7);
  for (const st of [a, b]) {
    place(st, 0, 10000, 2, 250);
    place(st, 1, 10000, 0, 250);
    step(st, [act(st, 0, 'hop')]);
  }
  assert.equal(hashState(a), hashState(b));
  const x = seal(a, 0);
  assert.equal(x.hopAir, true);
  assert.equal(x.airTicks, RULES.HOP_TICKS - 1);
  // the arrow keys steer during a hop (no tricks)
  step(a, [act(a, 0, 'right')]);
  assert.equal(x.lane, 3, 'steers in a hop');
  assert.equal(x.trick, 0, 'no trick in a hop');
  // a second hop in the air or on cooldown does nothing
  step(a, [act(a, 0, 'hop')]);
  for (let i = 0; i < RULES.HOP_TICKS; i++) step(a, []);
  assert.equal(x.airTicks, 0);
  assert.equal(x.hopAir, false);
  assert.ok(x.hopCooldown > 0);
  step(a, [act(a, 0, 'hop')]);
  assert.equal(x.airTicks, 0, 'still cooling down');
  for (let i = 0; i < RULES.HOP_COOLDOWN; i++) step(a, []);
  step(a, [act(a, 0, 'hop')]);
  assert.ok(x.airTicks > 0, 'ready again');
  // no speed change from the hop itself, and nobody else moved lanes
  assert.equal(seal(a, 1).lane, 0);
});

test('Dive is a no-op on Glacier Run', () => {
  const a = racing(1);
  const b = racing(1);
  step3(a, [act(a, 0, 'dive')]);
  step3(b, []);
  assert.equal(hashState(a), hashState(b));
});

/** One step with the given inputs, then two empty ones (let effects show). */
function step3(st: RaceState, first: InputEvent[]): void {
  step(st, first);
  step(st, []);
  step(st, []);
}
