/**
 * Public matchmaking (Quick Race) on a fake clock: placement, the timer rules,
 * lock, Start now, intermission and the vote, names, the per-IP cap, the
 * private-room budget, the wait list, cancel, disconnects, AFK and the cool-down.
 * Races are stubs (90 s, no sim): these tests are about rooms and timers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PLAYERS, PROTOCOL_VERSION, simFingerprint } from '@kasseal/seal-race-net';
import type { ServerMsg } from '@kasseal/seal-race-net';
import { SEATS } from '@kasseal/seal-race-sim';
import { loadPubConfig } from '../src/config.ts';
import type { ServerConfig } from '../src/config.ts';
import { DodgeTracker, decideTrack, onHumanJoin, openPub, pickRoom, startIntermission, suffixName } from '../src/matchmaker.ts';
import { World, create, join, queue, testConfig } from './harness.ts';
import type { TestClient } from './harness.ts';
import { stubRaces } from './stubRace.ts';

const PUB = loadPubConfig({});
const RACE_MS = 90_000;

function world(over: Partial<ServerConfig> = {}, raceMs = RACE_MS): World {
  return new World(testConfig({ joinBurst: 1000, createBurst: 1000, ...over }), () => 12345, stubRaces(raceMs));
}

let ipN = 0;
/** A client on its own IP (the per-IP cap is tested separately). */
function client(w: World, ip?: string): TestClient {
  return w.client(ip ?? `10.1.${(++ipN >> 8) & 255}.${ipN & 255}`);
}

const pub = (c: TestClient) => c.room!.pub!;
const left = (w: World, c: TestClient) => pub(c).startAt - w.now;
const errCode = (c: TestClient) => c.last('error')?.code;

test('protocol: queue / cancel / vote / startNow parse strictly; PROTOCOL_VERSION is 2', async () => {
  const { parseClientMsg } = await import('../src/validate.ts');
  assert.equal(PROTOCOL_VERSION, 2);
  assert.deepEqual(parseClientMsg('{"t":"queue","v":2,"name":"Seal","fp":"abc"}'), { t: 'queue', v: 2, name: 'Seal', fp: 'abc' });
  assert.deepEqual(parseClientMsg('{"t":"queue","v":2,"name":"Seal","loadout":{"bodyColor":"coral"}}'), { t: 'queue', v: 2, name: 'Seal', loadout: { bodyColor: 'coral' } });
  assert.equal(parseClientMsg('{"t":"queue","v":"2","name":"Seal"}'), null);
  assert.equal(parseClientMsg('{"t":"queue","v":2}'), null);
  assert.equal(parseClientMsg('{"t":"queue","v":2,"name":"Seal","loadout":[]}'), null);
  assert.deepEqual(parseClientMsg('{"t":"cancel"}'), { t: 'cancel' });
  assert.deepEqual(parseClientMsg('{"t":"vote","track":"ice-canyon"}'), { t: 'vote', track: 'ice-canyon' });
  assert.equal(parseClientMsg('{"t":"vote","track":"lava"}'), null);
  assert.deepEqual(parseClientMsg('{"t":"startNow","on":true}'), { t: 'startNow', on: true });
  assert.equal(parseClientMsg('{"t":"startNow","on":1}'), null);
});

test('rules (pure): fill-first pick, timer shortening, late newcomers, hard limit, vote, suffix, cool-down', () => {
  // pick: most humans, ties by the earliest start; skips locked, full and same-IP-capped rooms
  const a = { id: 'a', pub: openPub(0, PUB), humans: 3, sameIp: 0 };
  const b = { id: 'b', pub: openPub(1000, PUB), humans: 5, sameIp: 0 };
  const c = { id: 'c', pub: openPub(500, PUB), humans: 5, sameIp: 0 };
  assert.equal(pickRoom([a, b, c], 2000, PUB)!.id, 'c');
  c.sameIp = PUB.ipCap;
  assert.equal(pickRoom([a, b, c], 2000, PUB)!.id, 'b');
  assert.equal(pickRoom([a, b, c], 1000 + PUB.fillMs - PUB.lockMs - PUB.joinCutoffMs, PUB)?.id, undefined, 'all past the join cut-off');
  assert.equal(pickRoom([{ ...a, humans: MAX_PLAYERS }], 2000, PUB), null);
  // timers
  // defaults (slow launch demand): 60 s, 20 s at 6+, 5 s full, newcomers 10 s, hard 90 s
  assert.deepEqual([PUB.fillMs, PUB.busyHumans, PUB.busyMs, PUB.fullMs, PUB.lateMinMs, PUB.hardMs, PUB.interMs], [60_000, 6, 20_000, 5_000, 10_000, 90_000, 30_000]);
  const p = openPub(0, PUB);
  assert.equal(p.startAt, 60_000);
  onHumanJoin(p, 5, 5_000, PUB);
  assert.equal(p.startAt, 60_000, 'under 6 humans: unchanged');
  onHumanJoin(p, 6, 5_000, PUB);
  assert.equal(p.startAt, 25_000, '6 humans: at most 20 s left');
  onHumanJoin(p, 10, 6_000, PUB);
  assert.equal(p.startAt, 11_000, 'full: 5 s');
  const late = openPub(0, PUB);
  onHumanJoin(late, 2, 53_000, PUB);
  assert.equal(late.startAt, 63_000, 'a newcomer gets at least 10 s');
  const hard = openPub(0, { ...PUB, fillMs: 85_000 });
  onHumanJoin(hard, 2, 78_900, PUB);
  onHumanJoin(hard, 3, 82_700, PUB);
  assert.equal(hard.startAt, 90_000, 'never past 90 s from opening');
  // intermission: 30 s, 20 s when busy, never under 10 s
  const i = openPub(0, PUB);
  startIntermission(i, 2, 100_000, PUB);
  assert.equal(i.startAt, 130_000);
  startIntermission(i, 7, 100_000, PUB);
  assert.equal(i.startAt, 120_000);
  startIntermission(i, 10, 100_000, PUB);
  assert.equal(i.startAt, 110_000);
  // vote
  assert.equal(decideTrack({ 'glacier-run': 2, 'ice-canyon': 3 }, 'glacier-run'), 'ice-canyon');
  assert.equal(decideTrack({ 'glacier-run': 2, 'ice-canyon': 2 }, 'glacier-run'), 'glacier-run', 'a tie keeps the track');
  assert.equal(decideTrack({ 'glacier-run': 0, 'ice-canyon': 0 }, 'glacier-run'), 'ice-canyon', 'no votes: the next in the rotation');
  assert.equal(decideTrack({ 'glacier-run': 0, 'ice-canyon': 0 }, 'ice-canyon'), 'glacier-run');
  // a room still on a retired track moves on to the first track
  assert.equal(decideTrack({ 'glacier-run': 0, 'ice-canyon': 0 }, 'retired-track' as never), 'glacier-run');
  // names
  assert.equal(suffixName('Seal', ['seal']), 'Seal 2');
  assert.equal(suffixName('Seal', ['Seal', 'Seal 2']), 'Seal 3');
  assert.equal(suffixName('Sixteen Chars Ok', ['sixteen chars ok']), 'Sixteen Chars 2');
  assert.equal(suffixName('Free', ['Seal']), 'Free');
  // cool-down: the third dodge in 10 min starts 60 s
  const d = new DodgeTracker(PUB);
  assert.equal(d.add('ip', 0), false);
  assert.equal(d.add('ip', 1000), false);
  assert.equal(d.add('ip', 700_000), false, 'the first two fell out of the window');
  assert.equal(d.add('ip', 701_000), false);
  assert.equal(d.add('ip', 702_000), true);
  assert.equal(d.left('ip', 703_000), 59_000);
  assert.equal(d.left('ip', 762_000), 0);
});

test('quick race: the first player opens a public room (no host, ready, 40 s); the next ones fill it first', () => {
  const w = world();
  const a = client(w);
  queue(a, 'Alpha');
  const j = a.last('joined')!;
  assert.equal(j.room.kind, 'public');
  assert.equal(j.room.hostId, '');
  assert.equal(pub(a).phase, 'filling');
  assert.equal(left(w, a), PUB.fillMs);
  assert.equal(pub(a).lockAt, pub(a).startAt - PUB.lockMs);
  assert.equal(pub(a).humans, 1);
  assert.equal(pub(a).seats, MAX_PLAYERS);
  assert.equal(pub(a).startNowAt, w.now + PUB.soloSkipMs);
  assert.equal(a.room!.players[0]!.host, false);
  assert.equal(a.room!.players[0]!.ready, true, 'everyone counts as ready');
  assert.equal(a.room!.track, 'glacier-run', 'the first public room races Glacier');
  w.run(5_000, 100);
  const b = client(w);
  queue(b, 'Bravo');
  assert.equal(b.room!.code, a.room!.code, 'the second player joins the same room');
  assert.equal(a.room!.players.length, 2);
  assert.equal(w.manager.rooms.size, 1, 'no new room while one is filling');
  // host-only and lobby-only messages
  b.now({ t: 'settings', track: 'ice-canyon' });
  assert.equal(errCode(b), 'not-host');
  b.now({ t: 'start' });
  assert.equal(errCode(b), 'not-host');
  assert.equal(w.manager.metrics.mmPlaced.get({ how: 'new' }), 1);
  assert.equal(w.manager.metrics.mmPlaced.get({ how: 'existing' }), 1);
});

test('10 humans: the room locks at once and starts 5 s later; the 11th opens a second room (Canyon)', () => {
  const w = world();
  const cs: TestClient[] = [];
  let fullAt = 0;
  for (let i = 0; i < MAX_PLAYERS; i++) {
    w.run(500, 100);
    const c = client(w);
    queue(c, `Seal ${i}`);
    cs.push(c);
    fullAt = w.now;
  }
  const a = cs[0]!;
  assert.equal(a.room!.players.length, MAX_PLAYERS);
  assert.equal(pub(a).startAt, fullAt + PUB.fullMs, 'starts 5 s after the last seat filled');
  w.run(100, 100);
  assert.equal(pub(a).phase, 'locked');
  const x = client(w);
  queue(x, 'Xray');
  assert.notEqual(x.room!.code, a.room!.code);
  assert.equal(x.room!.track, 'ice-canyon', 'the second public room races Canyon');
  w.run(PUB.fullMs + 100, 100);
  const load = a.last('raceLoad')!.race;
  assert.equal(load.seats, SEATS);
  assert.equal(load.humans.length, MAX_PLAYERS);
  assert.equal(load.bots.length, 0);
  assert.ok(a.room!.pub!.phase === 'loading' || a.room!.pub!.phase === 'racing');
});

test('timer: 6 humans cut the wait to 20 s; a late newcomer gets 10 s; joins stop 1 s before the lock', () => {
  const w = world();
  const a = client(w);
  queue(a, 'Alpha');
  for (let i = 0; i < 4; i++) queue(client(w), `Seal ${i}`);
  assert.equal(left(w, a), PUB.fillMs, '5 humans: still the full wait');
  w.run(2_000, 100);
  queue(client(w), 'Sixth');
  assert.equal(left(w, a), PUB.busyMs);
  // late newcomer (fresh room): 7 s left → 10 s
  const w2 = world();
  const b = client(w2);
  queue(b, 'Bravo');
  w2.run(PUB.fillMs - 7_000, 100);
  queue(client(w2), 'Late');
  assert.equal(left(w2, b), PUB.lateMinMs);
  // past the cut-off (lockAt - 1 s) nobody else gets in: a new room opens
  w2.run(PUB.lateMinMs - PUB.lockMs - PUB.joinCutoffMs + 100, 100);
  const c = client(w2);
  queue(c, 'Charlie');
  assert.notEqual(c.room!.code, b.room!.code);
  // an invite link into the old room is refused once it locked
  w2.run(1_000, 100);
  assert.equal(pub(b).phase, 'locked');
  const d = client(w2);
  join(d, b.room!.code, 'Delta');
  assert.equal(errCode(d), 'race-in-progress');
});

test('solo: the race starts after the full wait with 9 test bots; the wait is measured', () => {
  const w = world();
  const a = client(w);
  queue(a, 'Alpha');
  w.run(PUB.fillMs - PUB.lockMs + 50, 50);
  assert.equal(pub(a).phase, 'locked');
  assert.equal(a.count('raceLoad'), 0);
  w.run(PUB.lockMs, 50);
  const load = a.last('raceLoad')!.race;
  assert.equal(load.seats, SEATS);
  assert.deepEqual(load.bots, Array.from({ length: SEATS - 1 }, (_, i) => i + 1));
  w.run(200, 50);
  assert.ok(a.last('raceStart'));
  assert.equal(pub(a).phase, 'racing');
  const m = w.manager.metrics;
  assert.equal(m.mmWait.total, 1);
  assert.equal(m.mmHumansPerRace.total, 1);
  assert.equal(m.racesStarted.get({ kind: 'public' }), 1);
});

test('Start now: offered after 10 s; solo moves the start to 3 s; with several players all must press', () => {
  const w = world();
  const a = client(w);
  queue(a, 'Alpha');
  a.now({ t: 'startNow', on: true });
  assert.equal(a.room!.players[0]!.startNow, false, 'too early: ignored');
  w.run(PUB.soloSkipMs, 100);
  a.now({ t: 'startNow', on: true });
  assert.equal(left(w, a), PUB.startNowMs);
  w.run(100, 100);
  assert.equal(pub(a).phase, 'locked');
  w.run(PUB.startNowMs, 100);
  assert.ok(a.last('raceLoad'));
  assert.equal(w.manager.metrics.mmStartNow.get(), 1);

  const w2 = world();
  const b = client(w2);
  const c = client(w2);
  queue(b, 'Bravo');
  queue(c, 'Charlie');
  w2.run(PUB.soloSkipMs, 100);
  b.now({ t: 'startNow', on: true });
  assert.equal(pub(b).startNow, 1);
  assert.ok(left(w2, b) > 20_000, 'one of two pressed: no change');
  c.now({ t: 'startNow', on: true });
  assert.equal(left(w2, b), PUB.startNowMs, 'both pressed');
});

test('intermission: the room stays together, votes the next track (change, tie, none), refills, starts again', () => {
  const w = world();
  const a = client(w);
  const b = client(w);
  const c = client(w);
  queue(a, 'Alpha');
  queue(b, 'Bravo');
  queue(c, 'Charlie');
  const code = a.room!.code;
  w.run(PUB.fillMs + 2_000 + RACE_MS, 100);
  assert.ok(a.last('raceEnd'));
  assert.equal(pub(a).phase, 'intermission');
  assert.equal(a.room!.code, code);
  assert.equal(a.room!.players.length, 3);
  assert.equal(a.room!.track, 'glacier-run');
  assert.equal(pub(a).nextTrack, 'ice-canyon', 'no votes yet: the other track leads');
  assert.ok(pub(a).voteUntil > w.now);
  const end = w.now;
  // votes: a changes its mind, b and c split → tie keeps Glacier
  a.now({ t: 'vote', track: 'ice-canyon' });
  a.now({ t: 'vote', track: 'glacier-run' });
  b.now({ t: 'vote', track: 'ice-canyon' });
  assert.deepEqual(pub(a).votes, { 'glacier-run': 1, 'ice-canyon': 1 });
  assert.equal(pub(a).nextTrack, 'glacier-run', 'a tie keeps the current track');
  assert.equal(a.room!.players.find((p) => p.name === 'Bravo')!.vote, 'ice-canyon');
  // a newcomer is placed here between races (backfill) and can vote
  const d = client(w);
  queue(d, 'Delta');
  assert.equal(d.room!.code, code);
  assert.equal(w.manager.metrics.mmPlaced.get({ how: 'backfill' }), 1);
  d.now({ t: 'vote', track: 'ice-canyon' });
  assert.equal(pub(a).nextTrack, 'ice-canyon');
  // votes close 10 s before the start; later votes change nothing
  w.run(pub(a).voteUntil - w.now + 100, 100);
  assert.equal(a.room!.track, 'ice-canyon');
  c.now({ t: 'vote', track: 'glacier-run' });
  c.now({ t: 'vote', track: 'glacier-run' });
  assert.equal(a.room!.track, 'ice-canyon');
  w.run(end + PUB.interMs + 200 - w.now, 100);
  const load = a.last('raceLoad')!.race;
  assert.equal(load.id, 2);
  assert.equal(load.track, 'ice-canyon');
  assert.equal(load.humans.length, 4);
  // vote outside a public room
  const p = client(w);
  create(p, 'Private');
  assert.equal(p.room!.kind, 'private');
  assert.equal(p.room!.pub, null);
  p.now({ t: 'vote', track: 'ice-canyon' });
  assert.equal(errCode(p), 'not-public');
  p.now({ t: 'startNow', on: true });
  assert.equal(errCode(p), 'not-public');
});

test('intermission timing: 20 s when busy, 10 s when full (results stay up), no votes → the track alternates', () => {
  const w = world();
  const cs: TestClient[] = [];
  for (let i = 0; i < MAX_PLAYERS; i++) { const c = client(w); queue(c, `Seal ${i}`); cs.push(c); }
  w.run(PUB.fullMs + 2_000 + RACE_MS, 100);
  const a = cs[0]!;
  assert.equal(pub(a).phase, 'intermission');
  assert.ok(Math.abs(left(w, a) - PUB.interMinMs) <= 2_000, `full: ~10 s (${left(w, a)})`);
  assert.ok(pub(a).voteUntil >= w.now, 'still a short vote');
  w.run(left(w, a) + 200, 100);
  assert.equal(a.last('raceLoad')!.race.track, 'ice-canyon', 'nobody voted: alternate');
});

test('names: a clash in a public room gets a number, never name-taken', () => {
  const w = world();
  const a = client(w);
  const b = client(w);
  const c = client(w);
  queue(a, 'Seal');
  queue(b, 'seal');
  queue(c, 'Seal');
  assert.deepEqual(a.room!.players.map((p) => p.name), ['Seal', 'seal 2', 'Seal 3']);
  c.now({ t: 'name', name: 'Seal' });
  assert.equal(a.room!.players[2]!.name, 'Seal 3');
  c.now({ t: 'name', name: 'Bravo' });
  assert.equal(a.room!.players[2]!.name, 'Bravo');
  b.now({ t: 'name', name: 'Bravo' });
  assert.equal(a.room!.players[1]!.name, 'Bravo 2');
  // an invite link into the public room works while it fills, with the same rule
  const d = client(w);
  join(d, a.room!.code, 'Seal');
  assert.equal(d.room!.code, a.room!.code);
  assert.equal(d.room!.players[3]!.name, 'Seal 2');
});

test('per-IP cap: at most 2 humans from one address in one public room; the extra tab goes elsewhere', () => {
  const w = world();
  const t1 = client(w, '7.7.7.7');
  const t2 = client(w, '7.7.7.7');
  const t3 = client(w, '7.7.7.7');
  queue(t1, 'Tab One');
  queue(t2, 'Tab Two');
  queue(t3, 'Tab Three');
  assert.equal(t1.room!.code, t2.room!.code);
  assert.notEqual(t3.room!.code, t1.room!.code);
  const t4 = client(w, '7.7.7.7');
  join(t4, t1.room!.code, 'Tab Four');
  assert.equal(errCode(t4), 'room-full');
});

test('private-room budget: private rooms stop at their share; Quick Race still opens rooms up to the cap', () => {
  const w = world({ maxRooms: 4, maxPrivateRooms: 2 });
  const p1 = client(w); create(p1, 'Priv One');
  const p2 = client(w); create(p2, 'Priv Two');
  const p3 = client(w); create(p3, 'Priv Three');
  assert.equal(errCode(p3), 'server-full');
  assert.equal(w.manager.metrics.roomsPrivateRefused.get(), 1);
  const q = [client(w, '8.8.8.8'), client(w, '8.8.8.8'), client(w, '8.8.8.8'), client(w, '8.8.8.8')];
  q.forEach((c, i) => queue(c, `Quick ${i}`));
  assert.equal(w.manager.rooms.size, 4);
  assert.ok(q.every((c) => c.room?.kind === 'public'), 'both public rooms open (2 per IP each)');
});

test('wait list at the room cap: FIFO positions, drained when a slot frees; cancel and disconnect leave it', () => {
  const w = world({ maxRooms: 1 });
  const a = client(w, '9.9.9.9');
  const b = client(w, '9.9.9.9');
  queue(a, 'Alpha');
  queue(b, 'Bravo');
  const c = client(w, '9.9.9.9');
  const d = client(w, '9.9.9.9');
  const e = client(w, '9.9.9.9');
  queue(c, 'Charlie');
  queue(d, 'Delta');
  queue(e, 'Echo');
  assert.equal(c.last('queued')!.pos, 1);
  assert.equal(d.last('queued')!.pos, 2);
  assert.equal(e.last('queued')!.pos, 3);
  assert.equal(c.last('queued')!.online, 3, 'two in the room + one waiting');
  assert.equal(c.room, null);
  // queue again while waiting: same place
  queue(d, 'Delta');
  assert.equal(d.last('queued')!.pos, 2);
  // cancel and disconnect leave the list; positions update (at most once a second)
  c.now({ t: 'cancel' });
  assert.equal(c.last('cancelled')!.reason, 'cancel');
  w.run(1_100, 100);
  assert.equal(d.last('queued')!.pos, 1);
  assert.equal(e.last('queued')!.pos, 2);
  e.drop();
  assert.equal(w.manager.waitList.size, 1);
  // the room closes when its players leave: the slot frees and the head of the list is placed
  a.now({ t: 'leave' });
  b.now({ t: 'cancel' });
  w.run(200, 100);
  assert.equal(d.room?.kind, 'public');
  assert.equal(w.manager.waitList.size, 0);
  assert.equal(w.manager.metrics.mmCancels.get({ phase: 'waitlist' }), 2);
});

test('cancel in every phase; leaving after the lock is a dodge; 3 dodges → 60 s cool-down', () => {
  const w = world();
  const a = client(w, '5.5.5.5');
  queue(a, 'Alpha');
  a.now({ t: 'cancel' });
  assert.equal(a.last('cancelled')!.reason, 'cancel');
  assert.equal(a.room, null);
  assert.equal(w.manager.rooms.size, 0, 'the empty public room closed');
  const m = w.manager.metrics;
  assert.equal(m.mmCancels.get({ phase: 'filling' }), 1);
  // three leaves after the lock
  for (let i = 0; i < 3; i++) {
    const keep = client(w);
    queue(keep, `Keep ${i}`);
    queue(a, 'Alpha');
    assert.equal(a.room!.code, keep.room!.code);
    w.run(left(w, a) - PUB.lockMs + 100, 100);
    assert.equal(pub(a).phase, 'locked');
    a.now({ t: 'leave' });
    keep.now({ t: 'leave' });
  }
  assert.equal(m.mmCancels.get({ phase: 'locked' }), 6, 'both left after the lock each time');
  assert.equal(m.mmCooldowns.get(), 1);
  assert.equal(m.mmStartFailed.get({ reason: 'empty' }), 3, 'locked rooms that emptied never started');
  const joins = a.count('joined');
  queue(a, 'Alpha');
  assert.equal(errCode(a), 'queue-cooldown');
  assert.equal(Number(a.last('error')!.msg), 60);
  assert.equal(a.count('joined'), joins, 'no seat during the cool-down');
  // private rooms are not affected
  create(a, 'Alpha');
  assert.equal(a.room!.kind, 'private');
  a.now({ t: 'leave' });
  w.run(PUB.cooldownMs, 1_000);
  queue(a, 'Alpha');
  assert.equal(a.last('joined')!.room.kind, 'public');
  // leaving in the intermission is free
  const b = client(w);
  queue(b, 'Bravo');
  w.run(left(w, b) + 2_000 + RACE_MS, 100);
  assert.equal(pub(b).phase, 'intermission');
  b.now({ t: 'cancel' });
  assert.equal(m.mmCancels.get({ phase: 'intermission' }), 1);
  assert.equal(m.mmCooldowns.get(), 1);
});

test('disconnect while filling: the seat waits for a resume, and is freed at the lock if still gone', () => {
  const w = world();
  const a = client(w);
  const b = client(w);
  queue(a, 'Alpha');
  queue(b, 'Bravo');
  b.drop();
  w.settle();
  assert.equal(a.room!.players[1]!.connected, false);
  w.run(5_000, 100);
  b.reconnect();
  w.run(200, 100);
  assert.equal(b.last('joined')!.resumed, true);
  assert.equal(a.room!.players[1]!.connected, true);
  b.drop();
  w.run(left(w, a) - PUB.lockMs + 200, 100);
  assert.equal(pub(a).phase, 'locked');
  assert.deepEqual(a.room!.players.map((p) => p.name), ['Alpha'], 'the ghost seat is gone before the race');
  w.run(PUB.lockMs, 100);
  assert.equal(a.last('raceLoad')!.race.humans.length, 1);
});

test('AFK: no input in two public races in a row → removed in the intermission ("Still there?")', () => {
  const w = world();
  const a = client(w);
  const b = client(w);
  queue(a, 'Idle');
  queue(b, 'Active');
  /** Run one race: b sends one input once its race started, a sends none. */
  const race = (wait: number) => {
    w.run(wait + 2_000, 100);
    const id = b.last('raceStart')!.race;
    b.now({ t: 'in', race: id, i: [[id, 400, 0]] });
    w.run(RACE_MS, 100);
  };
  race(PUB.fillMs);
  assert.equal(pub(b).phase, 'intermission');
  assert.equal(b.room!.players.length, 2, 'one idle race is fine');
  race(PUB.interMs);
  assert.equal(a.last('cancelled')?.reason, 'afk');
  assert.equal(a.room, null);
  assert.deepEqual(b.room!.players.map((p) => p.name), ['Active']);
  assert.equal(w.manager.metrics.mmAfkRemoved.get(), 1);
});

test('version: an outdated page is stopped before it takes a seat', () => {
  const w = world();
  const a = client(w);
  a.now({ t: 'queue', v: PROTOCOL_VERSION, fp: 'deadbeef', name: 'Alpha' });
  assert.equal(errCode(a), 'outdated');
  a.now({ t: 'queue', v: PROTOCOL_VERSION, name: 'Alpha' });
  assert.equal(errCode(a), 'version');
  a.now({ t: 'queue', v: 1, fp: simFingerprint(), name: 'Alpha' });
  assert.equal(errCode(a), 'version');
  assert.equal(w.manager.rooms.size, 0);
  // bad name / loadout
  a.now({ t: 'queue', v: PROTOCOL_VERSION, fp: simFingerprint(), name: 'x' });
  assert.equal(errCode(a), 'bad-name');
  a.now({ t: 'queue', v: PROTOCOL_VERSION, fp: simFingerprint(), name: 'Alpha', loadout: { bodyColor: 'gold' } });
  assert.equal(errCode(a), 'bad-loadout');
});

test('queue takes a join token (burst 20, then 1 per 3 s), not a create token', () => {
  const w = new World(testConfig({ createBurst: 1 }), undefined, stubRaces());
  const a = client(w);
  for (let i = 0; i < 20; i++) { queue(a, 'Alpha'); a.now({ t: 'cancel' }); }
  queue(a, 'Alpha');
  assert.equal(errCode(a), 'rate-limited');
  create(client(w, '6.6.6.6'), 'Other');
  assert.equal(w.manager.rooms.size, 1);
});

test('a reload resumes a public room; a private room switching to Quick Race leaves it', () => {
  const w = world();
  const a = client(w);
  queue(a, 'Alpha');
  const code = a.room!.code;
  a.drop();
  a.reconnect();
  w.run(100, 100);
  assert.equal(a.last('joined')!.resumed, true);
  assert.equal(a.room!.code, code);
  const p = client(w);
  const q = client(w);
  create(p, 'Papa');
  join(q, p.room!.code, 'Guest');
  q.now({ t: 'queue', v: PROTOCOL_VERSION, fp: simFingerprint(), name: 'Guest' });
  assert.equal(q.room!.code, code);
  assert.equal(p.room!.players.length, 1);
});

test('/stats counts (no codes, no names), cached; public rooms wake the idle pump', () => {
  const w = world();
  const cs: TestClient[] = [];
  for (let i = 0; i < 3; i++) { const c = client(w); queue(c, `Seal ${i}`); cs.push(c); }
  const s = w.manager.stats(w.now);
  assert.deepEqual(s, { online: 3, racing: 0, publicRooms: 1, filling: 1 });
  queue(client(w), 'Fourth');
  assert.deepEqual(w.manager.stats(w.now), s, 'cached for 2 s');
  w.run(PUB.statsCacheMs, 100);
  assert.equal(w.manager.stats(w.now).online, 4);
  assert.ok(w.manager.wakeIn(w.now) <= PUB.fillMs - PUB.lockMs);
  w.run(PUB.fillMs, 100);
  assert.equal(w.manager.stats(w.now + PUB.statsCacheMs).racing, 4);
  const view = JSON.stringify(w.manager.stats(w.now + 2 * PUB.statsCacheMs));
  assert.ok(!view.includes(cs[0]!.room!.code) && !view.includes('Seal'));
});

test('private rooms are unchanged: host, ready, start, no pub block', () => {
  const w = world();
  const a = client(w);
  const b = client(w);
  create(a, 'Alpha');
  join(b, a.room!.code, 'Bravo');
  assert.equal(a.room!.kind, 'private');
  assert.equal(a.room!.pub, null);
  assert.equal(a.room!.players[0]!.host, true);
  assert.equal('vote' in a.room!.players[0]!, false);
  join(client(w), a.room!.code, 'bravo');
  assert.equal(w.clients.at(-1)!.last('error')!.code, 'name-taken', 'private rooms still refuse a taken name');
  a.now({ t: 'ready', ready: true });
  b.now({ t: 'ready', ready: true });
  a.now({ t: 'start' });
  assert.ok(a.last('raceLoad'));
  w.run(RACE_MS + 3_000, 100);
  assert.ok(a.last('raceEnd'));
  assert.equal(a.room!.state, 'lobby');
  assert.ok(a.room!.players.every((p) => !p.ready), 'Ready cleared as before');
  assert.equal(w.manager.metrics.racesStarted.get({ kind: 'private' }), 1);
});

test('shutdown tells waiting players', () => {
  const w = world({ maxRooms: 1 });
  const a = client(w, '4.4.4.4');
  const b = client(w, '4.4.4.4');
  const c = client(w, '4.4.4.4');
  queue(a, 'Alpha');
  queue(b, 'Bravo');
  queue(c, 'Charlie');
  assert.ok(c.last('queued'));
  w.manager.shutdown();
  w.settle();
  const closed = c.inbox.filter((m): m is Extract<ServerMsg, { t: 'closed' }> => m.t === 'closed');
  assert.equal(closed[0]?.reason, 'shutdown');
});

// ---------------------------------------------------------------- merging small rooms between races

const SHORT = 30_000;

/** n players pressing Quick Race now (own IPs unless given). */
function crowd(w: World, n: number, prefix: string, ips: (string | undefined)[] = []): TestClient[] {
  return Array.from({ length: n }, (_, i) => {
    const c = client(w, ips[i]);
    queue(c, `${prefix} ${i + 1}`);
    return c;
  });
}

/** Room A races (30 s stub); returns when A's results have been up for the merge delay. */
function raceThenWait(w: World, a: TestClient[], extra = 300): void {
  w.run(300_000, 100, () => a[0]!.room?.pub?.phase === 'intermission');
  assert.equal(pub(a[0]!).phase, 'intermission');
  w.run(PUB.mergeDelayMs + extra, 100);
}

test('merge: a small room moves as one group into a fuller open room; ids, tokens, names and colours kept', () => {
  const w = world({}, SHORT);
  const a = crowd(w, 2, 'Ann');
  const c3 = client(w);
  c3.now({ t: 'queue', v: PROTOCOL_VERSION, fp: simFingerprint(), name: 'Coral', loadout: { bodyColor: 'coral' } });
  a.push(c3);
  const oldCode = a[0]!.room!.code;
  const before = a.map((c) => ({ id: c.me!.id, token: c.me!.token, name: c.room!.players.find((p) => p.id === c.me!.id)!.name }));
  w.run(left(w, a[0]!) + 2_000, 100);
  assert.equal(pub(a[0]!).phase, 'racing');
  const b = crowd(w, 5, 'Bob');
  assert.notEqual(b[0]!.room!.code, oldCode, 'A is racing: B is a new room');
  // A's race ends; its results stay up for the merge delay, then A moves into B (5 > 3)
  w.run(300_000, 100, () => a[0]!.room?.pub?.phase === 'intermission');
  w.run(PUB.mergeDelayMs - 1_000, 100);
  assert.equal(a[0]!.room!.code, oldCode, 'no move while the results are on screen');
  w.run(1_300, 100);
  const code = b[0]!.room!.code;
  for (const [i, c] of a.entries()) {
    const j = c.last('joined')!;
    assert.equal(j.merged, true);
    assert.equal(j.room.code, code);
    assert.equal(c.room!.code, code);
    assert.equal(c.me!.id, before[i]!.id);
    assert.equal(c.me!.token, before[i]!.token);
  }
  const names = b[0]!.room!.players.map((p) => p.name);
  assert.deepEqual(names, ['Bob 1', 'Bob 2', 'Bob 3', 'Bob 4', 'Bob 5', ...before.map((x) => x.name)], 'the group stays together, in order');
  assert.equal(b[0]!.room!.players.find((p) => p.name === 'Coral')!.loadout.bodyColor, 'coral');
  assert.equal(w.manager.rooms.size, 1);
  assert.equal(w.manager.metrics.mmMerges.get(), 1);
  assert.equal(w.manager.metrics.mmMergedPlayers.get(), 3);
  assert.equal(w.manager.metrics.roomsClosed.get({ reason: 'merged' }), 1);
  assert.ok(left(w, b[0]!) <= PUB.busyMs, '8 humans: the busy rule applies');
  // an invite link to the old code follows the players
  const d = client(w);
  join(d, oldCode, 'Dora');
  assert.equal(d.room!.code, code);
  // they all race together
  w.run(left(w, b[0]!) + 200, 100);
  assert.equal(b[0]!.last('raceLoad')!.race.humans.length, 9);
});

test('merge: two small rooms combine (the smaller moves into the larger)', () => {
  const w = world({ pub: { ...PUB, interMs: 60_000 } }, SHORT);
  const a = crowd(w, 2, 'Ann');
  w.run(left(w, a[0]!) + 2_000, 100);
  const b = crowd(w, 3, 'Bob');
  // B starts early (Start now), so both race; A ends first and finds nobody open
  w.run(PUB.soloSkipMs, 100);
  for (const c of b) c.now({ t: 'startNow', on: true });
  w.run(SHORT, 100);
  assert.equal(pub(a[0]!).phase, 'intermission');
  assert.equal(pub(b[0]!).phase, 'racing');
  assert.notEqual(a[0]!.room!.code, b[0]!.room!.code, 'A is past its merge delay, but B is racing: nothing open');
  // B ends: B (3) is the larger, A (2) moves in (B's own results are not interrupted: B stays put)
  w.run(300_000, 100, () => b[0]!.room?.pub?.phase === 'intermission');
  w.run(500, 100);
  assert.equal(a[0]!.room!.code, b[0]!.room!.code);
  assert.equal(b[0]!.room!.players.length, 5);
  assert.ok(a.every((c) => c.last('joined')!.merged === true));
  assert.ok(b.every((c) => c.count('joined') === 1), 'the larger room stays put');
});

test('merge: never past the target\'s lock, never over 10, never over the per-IP cap, never a room of 5+', () => {
  // over 10: A (4) + B (7) = 11
  const w = world({}, SHORT);
  const a = crowd(w, 4, 'Ann');
  w.run(left(w, a[0]!) + 2_000, 100);
  w.run(23_000, 100);
  const b = crowd(w, 7, 'Bob');
  raceThenWait(w, a, 0);
  assert.equal(pub(b[0]!).phase, 'filling');
  assert.notEqual(a[0]!.room!.code, b[0]!.room!.code, '4 + 7 > 10');

  // the per-IP cap: A has two from 7.7.7.7, B has one
  const w2 = world({}, SHORT);
  const a2 = crowd(w2, 3, 'Ann', ['7.7.7.7', '7.7.7.7']);
  w2.run(left(w2, a2[0]!) + 2_000, 100);
  const b2 = crowd(w2, 4, 'Bob', ['7.7.7.7']);
  raceThenWait(w2, a2);
  assert.notEqual(a2[0]!.room!.code, b2[0]!.room!.code, '3 from one address would break the cap');

  // the lock: B has locked (Start now) when A could merge
  const w3 = world({}, SHORT);
  const a3 = crowd(w3, 2, 'Ann');
  w3.run(left(w3, a3[0]!) + 2_000, 100);
  w3.run(SHORT - 15_000, 100);
  const b3 = crowd(w3, 3, 'Bob');
  w3.run(PUB.soloSkipMs, 100);
  for (const c of b3) c.now({ t: 'startNow', on: true });
  w3.run(5_000, 100);
  assert.ok(['locked', 'loading', 'racing'].includes(pub(b3[0]!).phase));
  assert.equal(pub(a3[0]!).phase, 'intermission');
  w3.run(PUB.mergeDelayMs, 100);
  assert.notEqual(a3[0]!.room!.code, b3[0]!.room!.code);
  assert.equal(w3.manager.metrics.mmMerges.get(), 0);

  // a room of 5 is not small: it keeps its room
  const w4 = world({}, SHORT);
  const a4 = crowd(w4, 5, 'Ann');
  w4.run(left(w4, a4[0]!) + 2_000, 100);
  const b4 = crowd(w4, 3, 'Bob');
  raceThenWait(w4, a4);
  assert.notEqual(a4[0]!.room!.code, b4[0]!.room!.code);
  for (const ww of [w, w2, w3, w4]) for (const r of ww.manager.rooms.values()) assert.ok(r.players.length <= MAX_PLAYERS);
});

test('merge: a player who dropped before the merge resumes into the new room with the old code', () => {
  const w = world({}, SHORT);
  const a = crowd(w, 2, 'Ann');
  w.run(left(w, a[0]!) + 2_000, 100);
  const b = crowd(w, 4, 'Bob');
  w.run(300_000, 100, () => a[0]!.room?.pub?.phase === 'intermission');
  const oldCode = a[1]!.room!.code;
  a[1]!.drop();
  w.run(PUB.mergeDelayMs + 300, 100);
  const code = b[0]!.room!.code;
  assert.equal(a[0]!.room!.code, code);
  const ghost = b[0]!.room!.players.find((p) => p.name === 'Ann 2')!;
  assert.equal(ghost.connected, false, 'the dropped player moved with the group');
  assert.equal(a[1]!.room!.code, oldCode);
  a[1]!.reconnect();
  w.run(200, 100);
  const j = a[1]!.last('joined')!;
  assert.equal(j.resumed, true);
  assert.equal(j.room.code, code);
  assert.equal(b[0]!.room!.players.find((p) => p.name === 'Ann 2')!.connected, true);
});
