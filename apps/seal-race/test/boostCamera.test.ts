/**
 * The boost framing tips the camera toward the local player's own seal. Online the player is rarely
 * seat 0; aiming at seat 0 turned the view backward and up whenever seat 0 was far behind on the slope.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3 } from 'three';
import { boostAim } from '../src/render/fx/boostAim.ts';

const MAX = 8;
function seats(): { pos: Float32Array; fwd: Float32Array } {
  return { pos: new Float32Array(MAX * 3), fwd: new Float32Array(MAX * 3) };
}
function put(s: { pos: Float32Array; fwd: Float32Array }, seat: number, p: number[], f: number[]): void {
  s.pos.set(p, seat * 3);
  s.fwd.set(f, seat * 3);
}

test('the boost aim is the player seat, not seat 0', () => {
  const s = seats();
  put(s, 0, [0, 80, 300], [0, 0, -1]); // a rival far behind and up the slope
  put(s, 3, [0, 0, -1], [0, 0, -1]); // the local player, just ahead of the camera
  const cam = new Vector3(0, 2, 4);
  const out = new Vector3();
  assert.equal(boostAim(s.pos, s.fwd, 3, cam, out), true);
  assert.deepEqual(out.toArray(), [0, 0, -6]);
  // the old seat-0 aim is refused by the distance guard, so it could never turn the view backward
  assert.equal(boostAim(s.pos, s.fwd, 0, cam, out), false);
});

test('a missing or non-finite frame never turns the view', () => {
  const s = seats();
  put(s, 2, [Number.NaN, Number.NaN, Number.NaN], [0, 0, -1]);
  assert.equal(boostAim(s.pos, s.fwd, 2, new Vector3(0, 2, 4), new Vector3()), false);
});
