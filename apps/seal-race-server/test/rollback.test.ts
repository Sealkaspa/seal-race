/** The client's rollback core: own inputs never stay pending for good (stale frames, a lost send, a reconnect). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COUNTDOWN_TICKS, TICK_HZ, createRace, raceSnapshot } from '@kasseal/seal-race-sim';
import { PENDING_STALE_TICKS, RESEND_MAX_AGE_TICKS, RollbackCore, actionCode, netConfig, netStep } from '@kasseal/seal-race-net';
import { World, create, join } from './harness.ts';

test('rollback core: an own input confirmed behind conf (a stale frame) is no longer pending; no rollback loop', () => {
  const bots = [1, 2, 3];
  const core = new RollbackCore(netConfig({ track: 'glacier-run', seats: 4, seed: 7, bots }), bots, 0);
  const T = COUNTDOWN_TICKS + 30;
  core.advance(T);
  // our press, tagged for tick T + 2
  const r = core.addLocal('left', T + 2)!;
  core.advance(T + 6);
  // the server's frames for the ticks up to T + 5 arrive first without it (as if re-ordered) ...
  core.frames(T + 5, []);
  core.advance(T + 8);
  // ... and then the frame that carries it, at a tick conf has already passed
  core.frames(T + 6, [[T + 2, 0, actionCode('left'), r.seq]]);
  assert.equal(core.pendingCount, 0, 'confirmed by its seq');
  // from here on, frames that match the prediction cause no rollback
  core.advance(T + 10);
  const before = core.rollbacks;
  for (let i = 0; i < 20; i++) {
    core.frames(T + 7 + i, []);
    core.advance(T + 12 + i);
  }
  assert.ok(core.rollbacks - before <= 1, `rollbacks after: ${core.rollbacks - before}`);
});

test('rollback core: an own input the server never got (sent while the socket was down) stops causing rollbacks', () => {
  // the lost-input case: one addLocal that is never confirmed, then frames every 3 ticks
  const setup = { track: 'glacier-run' as const, seed: 7, seats: 2, bots: [1] };
  const core = new RollbackCore(netConfig(setup), setup.bots, 0);
  let upTo = 0;
  const tick = (n: number) => {
    for (let i = 0; i < n; i++) {
      upTo += 1;
      if (upTo % 3 === 0) core.frames(upTo, []);
      core.advance(upTo + 2);
    }
  };
  tick(240);
  const before = core.rollbacks;
  core.addLocal('left', core.pred.tick + 1);
  tick(600);
  assert.equal(core.pendingCount, 0, 'given up after PENDING_STALE_TICKS');
  // it is re-applied (and corrected) only until conf is PENDING_STALE_TICKS past it: about one rollback per frames message until then
  const most = Math.ceil(PENDING_STALE_TICKS / 3) + 3;
  assert.ok(core.rollbacks - before <= most, `rollbacks: ${core.rollbacks - before} (was 199 of 200 frames messages)`);
  const after = core.rollbacks;
  tick(300);
  assert.equal(core.rollbacks, after, 'no more rollbacks once it is gone');
});

test('rollback core: a snapshot clears own inputs tagged before it; after a reconnect only recent ones are re-sent', () => {
  const setup = { track: 'glacier-run' as const, seed: 7, seats: 2, bots: [1] };
  const core = new RollbackCore(netConfig(setup), setup.bots, 0);
  const T = COUNTDOWN_TICKS + 30;
  core.advance(T);
  const old = core.addLocal('left', T)!;
  const recent = core.addLocal('right', T + 200 - RESEND_MAX_AGE_TICKS + 10)!;
  const fresh = core.addLocal('boost', T + 200)!;
  // after a reconnect at present tick T + 200: the press from 200 ticks ago is dropped, the recent ones go again
  const out = core.resendAfterReconnect(T + 200);
  assert.deepEqual(out.map(([seq]) => seq), [recent.seq, fresh.seq]);
  assert.equal(core.pendingCount, 2, 'the old one is no longer pending');
  void old;
  // the server's snapshot at T + 160: anything tagged before it is already in it (or lost): no longer pending
  const server = createRace(netConfig(setup));
  while (server.tick < T + 160) netStep(server, [], setup.bots);
  core.restore(raceSnapshot(server));
  assert.deepEqual(core.unconfirmed().map(([seq]) => seq), [fresh.seq]);
});

test('reconnect mid-race: a press made while the socket was down is re-sent, confirmed, and the rollbacks stop', () => {
  const w = new World();
  const a = w.client('1.1.1.1', 30);
  const b = w.client('2.2.2.2', 30);
  create(a, 'Alpha');
  join(b, a.room!.code, 'Bravo');
  a.now({ t: 'ready', ready: true });
  b.now({ t: 'ready', ready: true });
  a.send({ t: 'start' });
  w.run(8_000);
  const room = [...w.manager.rooms.values()][0]!;
  const race = room.race!;
  b.drop();
  w.run(500);
  // the player presses a key during the gap: the client takes it (pending) but nothing reaches the server
  const present = Math.floor(((w.now - b.startAt!) * TICK_HZ) / 1000);
  const lost = b.core!.addLocal('throw', present + 1)!;
  assert.equal(b.core!.pendingCount >= 1, true);
  w.run(300);
  b.reconnect();
  assert.ok(b.resent >= 1, 're-sent after the resume');
  w.run(2_000);
  assert.ok(race.humanLog.some(([, seat, code]) => seat === 1 && code === actionCode('throw')), 'the server applied the re-sent press');
  assert.equal(b.core!.unconfirmed().some(([seq]) => seq === lost.seq), false, 'confirmed (not pending)');
  // from here on the rollback count grows only with real corrections (other humans), never on every frames message
  b.autopilot = false;
  a.autopilot = false;
  w.run(1_000);
  const r0 = b.core!.rollbacks;
  w.run(5_000);
  assert.ok(b.core!.rollbacks - r0 <= 2, `rollbacks in 5 s after the reconnect: ${b.core!.rollbacks - r0}`);
  assert.equal(b.core!.pendingCount, 0);
  w.run(200_000, 4, () => a.results !== null && b.results !== null);
  assert.equal(b.core!.mismatch, null);
});
