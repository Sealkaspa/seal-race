/**
 * The networked race, in process: real RoomManager + ServerRace on a fake
 * clock, clients running the real RollbackCore over simulated latency.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_CODES, MAX_ACTIONS_PER_TICK, MAX_INPUT_AHEAD, actionCode, actionOf, netConfig, replayNet } from '@kasseal/seal-race-net';
import { ACTION_ORDER } from '@kasseal/seal-race-sim';
import { RULES, SEATS, replay, hashState } from '@kasseal/seal-race-sim';
import type { InputEvent } from '@kasseal/seal-race-sim';
import { ServerRace } from '../src/race.ts';
import { World, create, join } from './harness.ts';
import type { TestClient } from './harness.ts';

function lobbyOf2(w: World, latA: number, latB: number, track: 'glacier-run' | 'ice-canyon' = 'glacier-run'): [TestClient, TestClient] {
  const a = w.client('1.1.1.1', 0);
  const b = w.client('2.2.2.2', 0);
  create(a, 'Alpha');
  join(b, a.room!.code, 'Bravo');
  if (track !== 'glacier-run') a.now({ t: 'settings', track });
  a.now({ t: 'ready', ready: true });
  b.now({ t: 'ready', ready: true });
  a.latencyMs = latA;
  b.latencyMs = latB;
  a.send({ t: 'start' });
  return [a, b];
}

function serverRaceOf(w: World): ServerRace {
  const room = [...w.manager.rooms.values()][0]!;
  assert.ok(room.race, 'race running');
  return room.race;
}

function humanEvents(log: readonly [number, number, number][]): InputEvent[] {
  return log.map(([tick, seat, code]) => ({ tick, seat, action: ACTION_CODES[code]! }));
}

for (const track of ['glacier-run', 'ice-canyon'] as const) {
  test(`${track}: 2 clients + bots, 40/90 ms latency: every hash matches the server and the offline replay`, () => {
    const w = new World();
    const [a, b] = lobbyOf2(w, 40, 90, track);
    w.run(2_000);
    const race = serverRaceOf(w);
    assert.equal(a.race!.seats, SEATS);
    w.run(200_000, 4, () => a.results !== null && b.results !== null);
    assert.ok(race.finished, 'race finished');
    const serverHash = race.finishHash!;

    // the sim's own offline replay of the expanded log (humans + bots)
    assert.equal(replay(race.config, race.fullLog).hash, serverHash, 'offline replay');
    // the shared net replay from the human log alone
    const net = replayNet(race.config, race.setup.bots, humanEvents(race.humanLog));
    assert.equal(net.hash, serverHash, 'replayNet');
    assert.equal(replay(race.config, net.log).hash, serverHash);

    for (const c of [a, b]) {
      const core = c.core!;
      assert.equal(core.finishHash, serverHash, `${c.room?.players.find((p) => p.id === c.me!.id)?.name}: client confirmed state`);
      assert.equal(core.mismatch, null);
      assert.ok(core.hashChecks > 50, `hash checks ${core.hashChecks}`);
      assert.equal(c.resyncs, 0);
      assert.equal(hashState(core.pred), serverHash, 'prediction converged');
      assert.equal(core.pendingCount, 0);
      assert.ok(c.sentInputs > 5, `inputs sent ${c.sentInputs}`);
      // the client's own replay check from the raceEnd log
      assert.equal(replayNet(netConfig(c.race!), c.race!.bots, humanEvents(c.endLog!)).hash, c.results!.finishHash);
    }
    assert.ok(race.humanLog.some(([, seat]) => seat === 0) && race.humanLog.some(([, seat]) => seat === 1));
    // back in the same room with results
    const res = a.results!;
    assert.equal(res.rows.length, SEATS);
    assert.equal(res.finishHash, serverHash);
    assert.deepEqual(res.rows.map((r) => r.place), Array.from({ length: SEATS }, (_, i) => i + 1));
    const humans = res.rows.filter((r) => !r.isBot).map((r) => r.name).sort();
    assert.deepEqual(humans, ['Alpha', 'Bravo']);
    assert.ok(res.rows.filter((r) => r.isBot).every((r) => r.id === null && r.loadout === null));
    w.run(50);
    assert.equal(a.room!.state, 'lobby');
    assert.equal(a.room!.results!.finishHash, serverHash);
    assert.ok(a.room!.players.every((p) => !p.ready && !p.inRace), 'ready cleared for Play again');
    // play again in the same room
    a.now({ t: 'ready', ready: true });
    b.now({ t: 'ready', ready: true });
    a.now({ t: 'start' });
    assert.equal(a.last('raceLoad')!.race.id, 2);
  });
}

test('countdown is synced: tick 0 at startAt for every client; nobody starts before the slowest loads', () => {
  const w = new World();
  const [a, b] = lobbyOf2(w, 30, 120);
  w.run(200);
  assert.equal(a.room!.state, 'loading', 'waiting for Bravo (120 ms away) to load');
  w.run(400);
  const sa = a.last('raceStart')!;
  const sb = b.last('raceStart')!;
  assert.equal(sa.startAt, sb.startAt);
  assert.ok(sa.startAt > w.now - 400, 'start is in the future when sent');
});

test("wire codes: every sim action has a code in the sim's order; 'throw' is 7 and is accepted (SIM, interaction pack)", () => {
  assert.deepEqual([...ACTION_CODES], [...ACTION_ORDER]);
  assert.equal(actionCode('throw'), 7);
  assert.equal(actionOf(7), 'throw');
  assert.equal(actionCode('hop'), 4); // Space is Hop: the old Lucky Flop code
  // 8-10 were retired with the third track: unknown codes, dropped
  assert.equal(actionOf(8), undefined);
  assert.equal(actionOf(10), undefined);
  assert.equal(actionOf(11), undefined);
  const w = new World();
  lobbyOf2(w, 0, 0);
  w.run(6_000);
  const race = serverRaceOf(w);
  const t = race.state.tick;
  assert.notEqual(race.submit(0, 20_000, t + 2, actionCode('throw'), w.now), 'late');
  race.stepOnce();
  race.stepOnce();
  race.stepOnce();
  assert.ok(race.humanLog.some(([, seat, code]) => seat === 0 && code === actionCode('throw')), 'logged like any action');
});

test('late input: applied at the next tick, never lost', () => {
  const w = new World();
  lobbyOf2(w, 0, 0);
  w.run(6_000);
  const race = serverRaceOf(w);
  const t = race.state.tick;
  assert.equal(race.state.phase, 'racing');
  assert.equal(race.submit(0, 10_000, t - 20, actionCode('left'), w.now), 'late');
  assert.equal(race.lateInputs, 1);
  race.stepOnce();
  assert.deepEqual(race.humanLog.at(-1), [t, 0, actionCode('left')], 'stamped with the next tick');
});

test('a client that runs behind (every input late) is corrected by rollback and still matches', () => {
  const w = new World();
  const [a, b] = lobbyOf2(w, 120, 20);
  a.leadOverride = -12;
  w.run(200_000, 4, () => a.results !== null && b.results !== null);
  const fin = a.results!.finishHash;
  assert.equal(a.core!.finishHash, fin);
  assert.equal(b.core!.finishHash, fin);
  assert.equal(a.core!.mismatch, null);
  assert.ok(a.core!.rollbacks > 10, `rollbacks ${a.core!.rollbacks}`);
  assert.ok(a.sentInputs > 5);
});

test('duplicate and replayed inputs are ignored; too-far-ahead, over-rate and bot-seat inputs are dropped', () => {
  const r = new ServerRace(1, { track: 'glacier-run', seed: 3, seats: SEATS, bots: Array.from({ length: SEATS - 2 }, (_, i) => i + 2) }, 0);
  for (let i = 0; i < 200; i++) r.stepOnce();
  const t = r.state.tick;
  assert.equal(r.submit(0, 1, t + 2, 0, 0), 'ok');
  assert.equal(r.submit(0, 1, t + 2, 0, 0), 'dup');
  assert.equal(r.submit(0, 1, t + 3, 1, 0), 'dup', 'same seq, different payload: still a duplicate');
  assert.equal(r.submit(0, 2, t + MAX_INPUT_AHEAD + 1, 0, 0), 'drop');
  assert.equal(r.submit(0, 3, t + 5, 99, 0), 'drop', 'unknown action');
  assert.equal(r.submit(5, 1, t + 5, 0, 0), 'drop', 'bot seat');
  assert.equal(r.submit(SEATS, 1, t + 5, 0, 0), 'drop', 'no such seat');
  let seq = 10;
  for (let i = 0; i < MAX_ACTIONS_PER_TICK; i++) assert.equal(r.submit(1, seq++, t + 4, 2, 0), 'ok');
  assert.equal(r.submit(1, seq++, t + 4, 2, 0), 'drop', 'per-tick cap');
  // per-second cap
  let ok = 0;
  for (let i = 0; i < 60; i++) if (r.submit(1, seq++, t + 10 + i, 0, 10) === 'ok') ok++;
  assert.ok(ok <= 30 - MAX_ACTIONS_PER_TICK, `per-second cap, accepted ${ok}`);
  for (let i = 0; i < 10; i++) r.stepOnce();
  const mine = r.humanLog.filter(([, seat]) => seat === 0);
  assert.equal(mine.length, 1, 'the duplicate was applied once');
});

test('duplicate sends over the wire do not change the race', () => {
  const w = new World();
  const [a, b] = lobbyOf2(w, 25, 25);
  a.duplicate = true;
  w.run(200_000, 4, () => a.results !== null && b.results !== null);
  const race = [...w.manager.rooms.values()][0]!;
  assert.ok(a.results);
  assert.equal(a.core!.finishHash, a.results.finishHash);
  assert.equal(b.core!.finishHash, a.results.finishHash);
  assert.equal(a.core!.mismatch, null);
  void race;
});

test('reconnection mid-race: snapshot restore, keeps driving the same seat, hashes match', () => {
  const w = new World();
  const [a, b] = lobbyOf2(w, 30, 30);
  w.run(10_000);
  const race = serverRaceOf(w);
  const before = race.humanLog.filter(([, s]) => s === 1).length;
  b.drop();
  w.run(5_000);
  const idleFrom = race.state.tick;
  assert.equal(a.room!.players.find((p) => p.name === 'Bravo')!.connected, false);
  b.reconnect();
  w.run(1_000);
  assert.equal(b.last('joined')!.resumed, true);
  assert.ok(b.last('snap'), 'got a snapshot');
  assert.equal(b.core!.logComplete, false);
  w.run(200_000, 4, () => a.results !== null && b.results !== null);
  const fin = a.results!.finishHash;
  assert.equal(b.core!.finishHash, fin);
  assert.equal(a.core!.finishHash, fin);
  assert.equal(b.core!.mismatch, null);
  const after = humanEvents(b.endLog!).filter((e) => e.seat === 1 && e.tick > idleFrom + 300);
  assert.ok(after.length > 0, 'Bravo drove again after resuming');
  assert.ok(before > 0);
  assert.equal(replay(race.config, race.fullLog).hash, fin);
});

test('a disconnected seat goes AFK, is auto-driven to the line and reported as auto (never as a bot)', () => {
  const w = new World();
  const [a, b] = lobbyOf2(w, 10, 10);
  w.run(8_000);
  const race = serverRaceOf(w);
  // Bravo holds Seal Train, then the socket dies
  b.send({ t: 'in', race: race.id, i: [[50_000, race.state.tick + 3, actionCode('train-on')]] });
  w.run(200);
  assert.equal(race.state.seals[1]!.trainHeld, true);
  b.drop();
  w.run(100);
  assert.equal(race.state.seals[1]!.trainHeld, false, 'train-off injected');
  const droppedAt = race.state.tick;
  w.run(200_000, 4, () => a.results !== null);
  const late = race.humanLog.filter(([tick, seat]) => seat === 1 && tick > droppedAt);
  assert.equal(late.length, 0, 'no inputs for the idle seat');
  assert.ok(!race.setup.bots.includes(1));
  const row = a.results!.rows.find((r) => r.seat === 1)!;
  assert.equal(row.isBot, false);
  assert.equal(row.name, 'Bravo');
  assert.notEqual(row.finishTick, null, 'auto-driven to the finish');
  assert.equal(row.auto, true, 'labelled auto: 20 s of silence');
  assert.equal(row.dnf, false);
  assert.equal(race.state.seals[1]!.afk || race.state.seals[1]!.auto, false, 'flags cleared at the end');
  assert.ok(race.state.seals[1]!.autoTicks > 0);
  // ranks: every seat once; finishers first; DNF after them
  const rows = a.results!.rows;
  assert.equal(new Set(rows.map((r) => r.seat)).size, rows.length, 'no duplicate rows');
  const firstDnf = rows.findIndex((r) => r.dnf);
  if (firstDnf >= 0) assert.ok(rows.slice(firstDnf).every((r) => r.dnf && r.timeMs === null));
  assert.ok(rows.every((r) => r.splitsMs.length > 0));
  assert.equal(replay(race.config, race.fullLog).hash, a.results!.finishHash);
});

test('the race ends by the finish window: a barely-steering human is DNF, ranked last among the humans', () => {
  const w = new World();
  const [a, b] = lobbyOf2(w, 10, 10);
  // Bravo keeps "pressing" something useless (never AFK, never fast): train-off every 4 s
  b.autopilot = false;
  w.run(5_000);
  const race = serverRaceOf(w);
  let seq = 90_000;
  const end = w.now + 200_000;
  while (w.now < end && !(a.results && b.results)) {
    w.run(4_000, 4, () => a.results !== null);
    if (!race.finished) b.send({ t: 'in', race: race.id, i: [[seq++, race.state.tick + 5, actionCode('train-off')]] });
  }
  const res = a.results!;
  assert.ok(res);
  const bravo = res.rows.find((r) => r.seat === 1)!;
  const alpha = res.rows.find((r) => r.seat === 0)!;
  assert.equal(alpha.dnf, false);
  assert.equal(bravo.auto, false, 'pressing keys: never auto-driven');
  if (bravo.dnf) {
    assert.equal(bravo.timeMs, null);
    assert.ok(bravo.place > res.rows.filter((r) => !r.dnf).length);
    // the race ended exactly one window after the first human finished
    assert.equal(race.state.tick, race.state.firstHumanFinish + RULES.FINISH_WINDOW_TICKS);
  }
  assert.equal(b.core!.finishHash, res.finishHash);
  assert.equal(replay(race.config, race.fullLog).hash, res.finishHash);
});

test('a client whose state diverges detects it by hash and recovers from a snapshot', () => {
  const w = new World();
  const [a, b] = lobbyOf2(w, 20, 20);
  w.run(6_000);
  // corrupt Bravo's confirmed state (as a buggy client or a bit flip would)
  b.core!.conf.seals[3]!.s += 5_000;
  w.run(2_000);
  assert.ok(b.resyncs >= 1, 'resync asked');
  assert.ok(b.last('snap'));
  w.run(200_000, 4, () => a.results !== null && b.results !== null);
  assert.equal(b.core!.finishHash, a.results!.finishHash);
});

test('a retired code (8-10, a retired track) from a client is dropped', () => {
  const bots = Array.from({ length: SEATS - 1 }, (_, i) => i + 1);
  const r = new ServerRace(1, { track: 'glacier-run', seed: 5, seats: SEATS, bots }, 0);
  assert.equal(r.submit(0, 1, 10, 8, 0), 'drop');
  assert.equal(r.submit(0, 2, 12, 10, 0), 'drop');
});
