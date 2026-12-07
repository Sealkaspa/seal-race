/** Room lifecycle: create, join, full, ready/start gating, host migration, reconnect grace, expiry, rate limits. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PLAYERS, PROTOCOL_VERSION, simFingerprint } from '@kasseal/seal-race-net';
import { SEATS } from '@kasseal/seal-race-sim';
import { World, create, join, testConfig } from './harness.ts';

test('create a room, join by code (case-insensitive), see players with host flag', () => {
  const w = new World();
  const a = w.client('1.1.1.1');
  const b = w.client('2.2.2.2');
  create(a, 'Alpha');
  const code = a.room!.code;
  assert.equal(code.length, 10);
  assert.equal(a.room!.players.length, 1);
  assert.equal(a.room!.players[0]!.host, true);
  assert.equal(a.room!.fillBots, true, 'bots on by default');
  assert.equal(a.room!.track, 'glacier-run');
  join(b, code.toLowerCase(), 'Bravo');
  assert.equal(b.last('joined')!.resumed, false);
  assert.deepEqual(a.room!.players.map((p) => [p.name, p.host, p.ready, p.connected]), [['Alpha', true, false, true], ['Bravo', false, false, true]]);
  assert.equal(a.last('notice')!.kind, 'player-joined');
  assert.notEqual(a.me!.token, b.me!.token);
  assert.ok(!JSON.stringify(a.room).includes(b.me!.token), 'tokens never appear in the room view');
});

test('join errors: unknown code, name taken, bad name, bad loadout, version, room full', () => {
  const w = new World(testConfig({ joinBurst: 100 }));
  const a = w.client('1.1.1.1');
  create(a, 'Alpha');
  const code = a.room!.code;
  const x = w.client('9.9.9.9');
  join(x, 'ABCDEFGHJK', 'Xray');
  assert.equal(x.last('error')!.code, 'room-not-found');
  join(x, code, 'alpha');
  assert.equal(x.last('error')!.code, 'name-taken');
  join(x, code, 'fuck');
  assert.equal(x.last('error')!.code, 'bad-name');
  x.now({ t: 'join', v: PROTOCOL_VERSION, fp: simFingerprint(), room: code, name: 'Xray', loadout: { bodyColor: 'gold' } });
  assert.equal(x.last('error')!.code, 'bad-loadout');
  x.now({ t: 'join', v: 99, room: code, name: 'Xray' });
  assert.equal(x.last('error')!.code, 'version');
  for (let i = 1; i < MAX_PLAYERS; i++) join(w.client(`3.3.3.${i}`), code, `Seal ${i}`);
  assert.equal(a.room!.players.length, MAX_PLAYERS);
  assert.equal(MAX_PLAYERS, SEATS);
  join(x, code, 'Xray');
  assert.equal(x.last('error')!.code, 'room-full');
});

test('ready, settings and start are gated; host only; bots fill every seat', () => {
  const w = new World();
  const a = w.client('1.1.1.1');
  const b = w.client('2.2.2.2');
  create(a, 'Alpha');
  join(b, a.room!.code, 'Bravo');
  b.now({ t: 'settings', track: 'ice-canyon' });
  assert.equal(b.last('error')!.code, 'not-host');
  b.now({ t: 'start' });
  assert.equal(b.last('error')!.code, 'not-host');
  a.now({ t: 'ready', ready: true });
  a.now({ t: 'start' });
  assert.equal(a.last('error')!.code, 'not-ready', 'Bravo is not ready');
  b.now({ t: 'ready', ready: true });
  a.now({ t: 'settings', track: 'ice-canyon' });
  assert.equal(a.room!.track, 'ice-canyon');
  assert.ok(a.room!.players.every((p) => !p.ready), 'a track change clears Ready');
  a.now({ t: 'settings', fillBots: false });
  assert.equal(a.room!.fillBots, false);
  a.now({ t: 'settings', fillBots: true });
  b.now({ t: 'loadout', loadout: { bodyColor: 'violet' } });
  assert.equal(a.room!.players[1]!.loadout.bodyColor, 'violet');
  b.now({ t: 'loadout', loadout: { bodyColor: 'rainbow' } });
  assert.equal(b.last('error')!.code, 'bad-loadout');
  a.now({ t: 'ready', ready: true });
  b.now({ t: 'ready', ready: true });
  a.now({ t: 'start' });
  const load = a.last('raceLoad')!.race;
  assert.equal(load.seats, SEATS);
  assert.equal(load.track, 'ice-canyon');
  assert.deepEqual(load.bots, Array.from({ length: SEATS - 2 }, (_, i) => i + 2));
  assert.equal(load.you, 0);
  assert.equal(b.last('raceLoad')!.race.you, 1);
  assert.equal(a.room!.state, 'loading');
  a.now({ t: 'start' });
  assert.equal(a.last('error')!.code, 'race-in-progress');
});

test('bots off: only the humans race', () => {
  const w = new World();
  const a = w.client('1.1.1.1');
  create(a, 'Alpha');
  a.now({ t: 'settings', fillBots: false });
  a.now({ t: 'ready', ready: true });
  a.now({ t: 'start' });
  const load = a.last('raceLoad')!.race;
  assert.equal(load.seats, 1);
  assert.deepEqual(load.bots, []);
});

test('bot count (private rooms): 1v1, 1 + 3 bots, 2 humans + 2 bots; old boolean still works', () => {
  const w = new World();
  const a = w.client('1.1.1.1');
  create(a, 'Alpha');
  assert.equal(a.room!.bots, SEATS - 1, 'a new room fills to 10 as before');
  const start = (...cs: typeof a[]) => { for (const c of cs) c.now({ t: 'ready', ready: true }); a.now({ t: 'start' }); return a.last('raceLoad')!.race; };
  a.now({ t: 'settings', bots: 1 });
  assert.equal(a.room!.bots, 1);
  assert.equal(a.room!.fillBots, false);
  let load = start(a);
  assert.equal(load.seats, 2, '1v1');
  assert.deepEqual(load.bots, [1]);
  // a fresh room for the next cases
  const w2 = new World();
  const h = w2.client('1.1.1.1'), g = w2.client('2.2.2.2');
  create(h, 'Hana');
  h.now({ t: 'settings', bots: 3 });
  h.now({ t: 'ready', ready: true });
  h.now({ t: 'start' });
  load = h.last('raceLoad')!.race;
  assert.equal(load.seats, 4, '1 + 3 bots');
  assert.deepEqual(load.bots, [1, 2, 3]);
  const w3 = new World();
  const x = w3.client('1.1.1.1'), y = w3.client('2.2.2.2');
  create(x, 'Xray');
  join(y, x.room!.code, 'Yank');
  x.now({ t: 'settings', bots: 2 });
  x.now({ t: 'ready', ready: true });
  y.now({ t: 'ready', ready: true });
  x.now({ t: 'start' });
  load = x.last('raceLoad')!.race;
  assert.equal(load.seats, 4, '2 humans + 2 bots');
  assert.deepEqual(load.bots, [2, 3]);
  // bad counts are refused; the old boolean maps to 9 / 0
  const w4 = new World();
  const z = w4.client('1.1.1.1');
  create(z, 'Zulu');
  // out of range never reaches 0..9 (validate.ts refuses it on the wire; the room clamps as well)
  z.now({ t: 'settings', bots: -1 });
  assert.equal(z.room!.bots, 0);
  z.now({ t: 'settings', bots: 25 });
  assert.equal(z.room!.bots, SEATS - 1);
  z.now({ t: 'settings', fillBots: false });
  assert.equal(z.room!.bots, 0);
  z.now({ t: 'settings', fillBots: true });
  assert.equal(z.room!.bots, SEATS - 1);
});

test('bot count: humans who join take the seats of the latest bots', () => {
  const w = new World();
  const cs = Array.from({ length: 9 }, (_, i) => w.client(`9.9.9.${i}`));
  create(cs[0]!, 'Hana');
  cs[0]!.now({ t: 'settings', bots: 6 });
  const code = cs[0]!.room!.code;
  for (let i = 1; i < 6; i++) join(cs[i]!, code, `Pup${i}`);
  // 6 humans + 6 bots wanted: only 4 bots fit
  for (const c of cs.slice(0, 6)) c.now({ t: 'ready', ready: true });
  cs[0]!.now({ t: 'start' });
  const load = cs[0]!.last('raceLoad')!.race;
  assert.equal(load.seats, SEATS);
  assert.equal(load.bots.length, 4);
  assert.equal(cs[0]!.room!.bots, 6, 'the host\'s count is kept: the bots come back if a seat frees');
});

test('host leaves: host passes to the next player by join order; empty room closes and its link dies', () => {
  const w = new World();
  const [a, b, c] = [w.client('1.1.1.1'), w.client('2.2.2.2'), w.client('3.3.3.3')];
  create(a, 'Alpha');
  const code = a.room!.code;
  join(b, code, 'Bravo');
  join(c, code, 'Charlie');
  a.now({ t: 'leave' });
  assert.equal(b.room!.hostId, b.me!.id);
  const n = b.last('notice')!;
  assert.equal(n.kind, 'host-left');
  assert.equal(n.name, 'Alpha');
  assert.equal(n.host, b.me!.id);
  b.now({ t: 'leave' });
  assert.equal(c.room!.hostId, c.me!.id);
  c.now({ t: 'leave' });
  assert.equal(w.manager.rooms.size, 0);
  const d = w.client('4.4.4.4');
  join(d, code, 'Delta');
  assert.equal(d.last('error')!.code, 'room-closed');
});

test('a dropped player keeps the slot for 20 s, can resume, else is removed (host passes)', () => {
  const w = new World();
  const a = w.client('1.1.1.1');
  const b = w.client('2.2.2.2');
  create(a, 'Alpha');
  join(b, a.room!.code, 'Bravo');
  a.drop();
  w.run(10);
  assert.equal(b.last('notice')!.kind, 'player-dropped');
  assert.equal(b.room!.players[0]!.connected, false);
  assert.equal(b.room!.hostId, a.me!.id, 'host kept during the grace');
  w.run(15_000, 50);
  a.reconnect();
  w.run(20);
  assert.equal(a.last('joined')!.resumed, true);
  assert.equal(a.room!.players[0]!.connected, true);
  assert.equal(b.last('notice')!.kind, 'player-back');
  // drop again and wait out the grace
  a.drop();
  w.run(21_000, 100);
  assert.equal(b.room!.players.length, 1);
  assert.equal(b.room!.hostId, b.me!.id);
  assert.equal(b.last('notice')!.kind, 'host-left');
  // the old token no longer works
  a.reconnect();
  w.run(20);
  assert.equal(a.last('error')!.code, 'resume-failed');
});

test('resume with a wrong token fails; a second socket with the right token takes over', () => {
  const w = new World();
  const a = w.client('1.1.1.1');
  create(a, 'Alpha');
  const x = w.client('6.6.6.6');
  x.now({ t: 'resume', v: PROTOCOL_VERSION, fp: simFingerprint(), room: a.room!.code, token: 'x'.repeat(32) });
  assert.equal(x.last('error')!.code, 'resume-failed');
  const a2 = w.client('1.1.1.1');
  a2.now({ t: 'resume', v: PROTOCOL_VERSION, fp: simFingerprint(), room: a.room!.code, token: a.me!.token });
  assert.equal(a2.last('joined')!.resumed, true);
  assert.equal(a.last('closed')!.reason, 'shutdown', 'the stale socket is told');
});

test('idle rooms expire after 30 min; activity keeps them; expired links say so', () => {
  const w = new World();
  const a = w.client('1.1.1.1');
  create(a, 'Alpha');
  const code = a.room!.code;
  w.run(20 * 60_000, 1000);
  a.now({ t: 'ready', ready: true });
  w.run(20 * 60_000, 1000);
  assert.equal(w.manager.rooms.size, 1, 'activity 20 min ago: still open');
  w.run(11 * 60_000, 1000);
  assert.equal(w.manager.rooms.size, 0);
  assert.equal(a.last('closed')!.reason, 'expired');
  const b = w.client('2.2.2.2');
  join(b, code, 'Bravo');
  assert.equal(b.last('error')!.code, 'room-expired');
});

test('room creation and joins are rate-limited per IP', () => {
  const w = new World(testConfig({ createBurst: 3, joinBurst: 4 }));
  const ip = '7.7.7.7';
  for (let i = 0; i < 3; i++) {
    const c = w.client(ip);
    create(c, `Maker ${i}`);
    assert.ok(c.room, `room ${i}`);
  }
  const over = w.client(ip);
  create(over, 'Maker 9');
  assert.equal(over.last('error')!.code, 'rate-limited');
  const other = w.client('8.8.8.8');
  create(other, 'Other');
  assert.ok(other.room, 'another IP is not limited');
  const code = other.room!.code;
  for (let i = 0; i < 4; i++) join(w.client('5.5.5.5'), code, `J ${i}`);
  const j = w.client('5.5.5.5');
  join(j, code, 'J 9');
  assert.equal(j.last('error')!.code, 'rate-limited');
  w.run(130_000, 1000);
  create(over, 'Maker 9');
  assert.ok(over.room, 'refilled after the refill period');
});

test('lobby-only messages are ignored during a race; late joiners wait in the lobby', () => {
  const w = new World();
  const a = w.client('1.1.1.1');
  create(a, 'Alpha');
  a.now({ t: 'ready', ready: true });
  a.now({ t: 'start' });
  w.run(200);
  assert.equal(a.room!.state, 'racing');
  a.now({ t: 'settings', track: 'ice-canyon' });
  assert.equal(a.room!.track, 'glacier-run');
  const b = w.client('2.2.2.2');
  join(b, a.room!.code, 'Bravo');
  assert.equal(b.room!.state, 'racing');
  assert.equal(b.room!.players.find((p) => p.name === 'Bravo')!.inRace, false);
  assert.equal(b.count('raceLoad'), 0);
});

test('build fingerprint: another sim build gets "outdated", a page without one gets "version"; the same build joins', () => {
  const w = new World();
  const a = w.client('1.1.1.1');
  create(a, 'Alpha');
  const code = a.room!.code;
  assert.match(simFingerprint(), /^[0-9a-f]{8}$/);
  assert.equal(simFingerprint(), simFingerprint(), 'stable');
  const x = w.client('2.2.2.2');
  x.now({ t: 'join', v: PROTOCOL_VERSION, fp: 'deadbeef', room: code, name: 'Xray' });
  assert.equal(x.last('error')!.code, 'outdated');
  x.now({ t: 'join', v: PROTOCOL_VERSION, room: code, name: 'Xray' });
  assert.equal(x.last('error')!.code, 'version', 'a page from before the fingerprint');
  x.now({ t: 'create', v: PROTOCOL_VERSION, fp: '00000000', name: 'Xray' });
  assert.equal(x.last('error')!.code, 'outdated');
  x.now({ t: 'resume', v: PROTOCOL_VERSION, fp: '00000000', room: code, token: a.me!.token });
  assert.equal(x.last('error')!.code, 'outdated', 'a stale page cannot resume into a race either');
  assert.equal(a.room!.players.length, 1, 'nobody got in');
  join(x, code, 'Xray');
  assert.equal(a.room!.players.length, 2);
});
