/** The 10-pedestal lobby layout (lobby/spots.ts) and the Quick Race UI state (lobby/matchmaking.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BACK_CENTRE, backRowWanted, FRONT_SEATS, newRiseBursts, RISE_S, riseBurstsDue, riseEase, drawSlots, farSpot, hopAt, HOP_S, lobbySpots, nextOpenSpot, PEDESTALS, riserHeight, ROW, spotHeight, SPOTS, tagHeight,
} from '../src/lobby/spots.ts';
import type { SpotState } from '../src/lobby/spots.ts';
import {
  BUSY_HUMANS, fmtClock, lobbyErrorOf, waitShare, overlayOf, parseRoomCode, pubBanner, SKIP_AFTER_MS, startNowState, statsLine, toPubInfo, voteState,
} from '../src/lobby/matchmaking.ts';
import { DEFAULT_LOADOUT, LOBBY_SIZE } from '../src/lobby/types.ts';
import { DEFAULT_BOTS, MAX_BOTS, effectiveBots, raceSeats, stepBots, withBots } from '../src/lobby/bots.ts';
import type { LobbyPlayer, PubInfo } from '../src/lobby/types.ts';

const player = (id: string, slot: number, extra: Partial<LobbyPlayer> = {}): LobbyPlayer => ({
  id, name: `P${id}`, slot, ready: false, host: false, ping: null, loadout: { ...DEFAULT_LOADOUT }, ...extra,
});
const state = (players: LobbyPlayer[], youId: string, extra: Partial<SpotState> = {}): SpotState => ({
  players, youId, hostId: players[0]?.id ?? '', lastResults: null, view: 'lobby', ...extra,
});

// ------------------------------------------------------------------ layout

test('ten pedestals, one per seat, two arcs of five, none overlapping', () => {
  assert.equal(PEDESTALS, 10);
  assert.equal(LOBBY_SIZE, 10);
  assert.equal(SPOTS.length, PEDESTALS);
  assert.equal(ROW.filter((r) => r === 0).length, 5);
  assert.equal(ROW.filter((r) => r === 1).length, 5);
  assert.deepEqual(SPOTS[0], [0, 0, 0], 'you stand in the centre front');
  for (let i = 0; i < PEDESTALS; i++) {
    for (let j = i + 1; j < PEDESTALS; j++) {
      const d = Math.hypot(SPOTS[i]![0] - SPOTS[j]![0], SPOTS[i]![2] - SPOTS[j]![2]);
      assert.ok(d >= 1.75, `pedestals ${i} and ${j} are ${d.toFixed(2)} m apart`);
    }
  }
});

test('the back arc stands behind the front arc and higher; the back centre on the top step', () => {
  const frontZ = Math.min(...SPOTS.filter((_, i) => ROW[i] === 0).map((p) => p[2]));
  for (let i = 0; i < PEDESTALS; i++) {
    if (ROW[i] === 1) {
      assert.ok(riserHeight(i) > 0);
      assert.ok(SPOTS[i]![2] < frontZ + 0.2, `back spot ${i} is behind the front arc`);
      assert.ok(farSpot(i));
    } else assert.equal(riserHeight(i), 0);
  }
  assert.ok(riserHeight(BACK_CENTRE) > Math.max(...[5, 6, 8, 9].map(riserHeight)));
  assert.ok(tagHeight(BACK_CENTRE) > tagHeight(5));
  assert.ok(spotHeight(0, true) > spotHeight(0, false), 'the winner stands raised after a race');
  // the arcs are symmetric left / right
  for (const [x, , z] of SPOTS) {
    if (x === 0) continue;
    assert.ok(SPOTS.some(([x2, , z2]) => Math.abs(x2 + x) < 1e-9 && Math.abs(z2 - z) < 1e-9), `no mirror for ${x}, ${z}`);
  }
});

test('drawSlots: you in the centre, the others in join order, ten slots', () => {
  const ps = [player('a', 0), player('b', 1), player('me', 2), player('c', 3)];
  const slots = drawSlots(state(ps, 'me'));
  assert.equal(slots.length, PEDESTALS);
  assert.deepEqual(slots.map((p) => p?.id ?? null), ['me', 'a', 'b', 'c', null, null, null, null, null, null]);
  const full = Array.from({ length: 10 }, (_, i) => player(`p${i}`, i));
  assert.equal(drawSlots(state(full, 'p9')).filter(Boolean).length, 10);
  assert.equal(drawSlots(state(full, 'p9'))[0]!.id, 'p9');
});

test('nextOpenSpot is where the next arrival hops in', () => {
  const ps = [player('me', 0), player('a', 1)];
  const e = lobbySpots(state(ps, 'me'));
  assert.equal(nextOpenSpot(e), 2);
  const full = lobbySpots(state(Array.from({ length: 10 }, (_, i) => player(`p${i}`, i)), 'p0'));
  assert.equal(nextOpenSpot(full), -1);
});

test('post view with ten humans: the winner on the gold pedestal, everyone placed, no eleventh spot', () => {
  const ps = Array.from({ length: 10 }, (_, i) => player(`p${i}`, i));
  const lastResults = ps.map((p, i) => ({ place: i + 1, name: p.name, playerId: p.id, timeS: 80 + i, dnf: false })).reverse()
    .map((r, i) => ({ ...r, place: i + 1 }));
  const e = lobbySpots(state(ps, 'p0', { view: 'post', lastResults }));
  assert.equal(e.length, PEDESTALS);
  assert.equal(e[0]!.role, 'winner');
  assert.equal(e[0]!.id, 'p9');
  assert.equal(e.filter((x) => x?.role === 'cheer').length, 2);
  assert.equal(e.filter(Boolean).length, 10);
});

test('post view with a bot winner keeps the room on the other nine pedestals', () => {
  const ps = [player('me', 0), player('a', 1)];
  const lastResults = [{ place: 1, name: 'TEST BOT 3', playerId: null, timeS: 70, dnf: false }, { place: 2, name: 'Pme', playerId: 'me', timeS: 71, dnf: false }];
  const e = lobbySpots(state(ps, 'me', { view: 'post', lastResults }));
  assert.equal(e[0]!.bot, true);
  assert.equal(e[1]!.id, 'me');
  assert.equal(e[1]!.role, 'cheer');
  assert.equal(e[2]!.role, 'sulk');
  assert.equal(e.length, PEDESTALS);
});

test('hop-in: leaves the snow, peaks mid-way, lands at HOP_S', () => {
  assert.equal(hopAt(0).k, 0);
  assert.equal(hopAt(0).lift, 0);
  const mid = hopAt(HOP_S / 2);
  assert.ok(Math.abs(mid.k - 0.5) < 1e-9);
  assert.ok(mid.lift > 1);
  assert.ok(!mid.landed);
  assert.deepEqual(hopAt(HOP_S), { k: 1, lift: 0, landed: true });
});

// ------------------------------------------------------------------ matchmaking state

const pub = (o: Partial<PubInfo> = {}): PubInfo => ({
  phase: 'filling', startAt: 40_000, lockAt: 35_000, humans: 1, votes: { 'glacier-run': 0, 'ice-canyon': 0 }, nextTrack: 'glacier-run',
  startNow: 0, skipAt: 10_000, voteUntil: 0, startNowMine: false, myVote: null, ...o,
});

test('overlay priority: name, error, still there, wait list, searching, menu, room', () => {
  const base = { nameAsk: false, error: null, stillThere: false, menu: false, searching: false, queuePos: null };
  assert.equal(overlayOf(base), 'room');
  assert.equal(overlayOf({ ...base, menu: true }), 'menu');
  assert.equal(overlayOf({ ...base, menu: true, searching: true }), 'searching');
  assert.equal(overlayOf({ ...base, menu: true, searching: true, queuePos: 3 }), 'queued');
  assert.equal(overlayOf({ ...base, menu: true, stillThere: true }), 'still-there');
  assert.equal(overlayOf({ ...base, menu: true, error: 'busy', stillThere: true }), 'error');
  assert.equal(overlayOf({ ...base, nameAsk: true, error: 'busy' }), 'name');
});

test('toPubInfo: the net layer\'s local-clock times, stand-ins for missing fields', () => {
  const local = { seenAt: 1_000, startNowMine: true, myVote: 'ice-canyon' as const };
  const p = toPubInfo({ phase: 'filling', startsAtMs: 41_000, humans: 4, votes: { 'ice-canyon': 2 } }, 'glacier-run', local);
  assert.equal(p.startAt, 41_000);
  assert.equal(p.lockAt, 36_000, 'lock 5 s before the start when it is left out');
  assert.equal(p.skipAt, 1_000 + SKIP_AFTER_MS, 'Start now 10 s after this client first saw the room');
  assert.equal(p.voteUntil, 0, 'no vote while filling');
  assert.deepEqual(p.votes, { 'glacier-run': 0, 'ice-canyon': 2 });
  assert.equal(p.nextTrack, 'glacier-run');
  assert.equal(p.startNowMine, true);
  assert.equal(p.myVote, 'ice-canyon');
  // the server's word wins when it sends it; startNowAtMs 0 = not offered
  const q = toPubInfo({
    phase: 'intermission', startsAtMs: 9_000, lockAtMs: 4_000, voteUntilMs: 3_000, startNowAtMs: 0, myStartNow: false, myVote: null, humans: 99,
  }, 'ice-canyon', local);
  assert.equal(q.lockAt, 4_000);
  assert.equal(q.voteUntil, 3_000);
  assert.equal(q.skipAt, Infinity);
  assert.equal(q.startNowMine, false);
  assert.equal(q.myVote, null);
  assert.equal(q.humans, LOBBY_SIZE, 'clamped to the room size');
  assert.equal(toPubInfo({ phase: 'bogus' }, 'glacier-run', local).phase, 'filling');
  assert.equal(toPubInfo({ phase: 'intermission', startsAtMs: 30_000 }, 'glacier-run', local).voteUntil, 20_000);
});

test('server errors map to their own cards; the rate limit never hangs the lobby', () => {
  assert.equal(lobbyErrorOf('rate-limited'), 'busy');
  assert.equal(lobbyErrorOf('queue-cooldown'), 'cooldown');
  assert.equal(lobbyErrorOf('server-full'), 'server-full');
  assert.equal(lobbyErrorOf('connection'), 'unreachable');
  assert.equal(lobbyErrorOf('room-full'), 'full');
  assert.equal(lobbyErrorOf('race-in-progress'), 'closed');
  assert.equal(lobbyErrorOf('name-taken'), 'name');
  assert.equal(lobbyErrorOf('not-public'), null);
  assert.equal(lobbyErrorOf('not-host'), null);
});

test('banner: X / 10, the clock, the big 5-4-3-2-1 only in the last five seconds', () => {
  const p = pub({ humans: 6, startAt: 24_000 });
  const b = pubBanner(p, 'glacier-run', 0);
  assert.equal(b.title, 'Public race');
  assert.equal(b.track, 'Glacier Run');
  assert.equal(b.count, '6 / 10 racers');
  assert.equal(b.timer, 'starts in 0:24');
  assert.equal(b.big, null);
  assert.equal(pubBanner(p, 'glacier-run', 19_100).big, 5);
  assert.equal(pubBanner(p, 'glacier-run', 23_500).big, 1);
  assert.equal(pubBanner(p, 'glacier-run', 24_000).big, null);
  assert.equal(pubBanner(p, 'glacier-run', 25_000).timer, 'starting…');
  assert.equal(pubBanner(pub({ humans: 10 }), 'glacier-run', 0).full, true);
  const between = pubBanner(pub({ phase: 'intermission', nextTrack: 'ice-canyon', startAt: 25_000 }), 'glacier-run', 0);
  assert.equal(between.title, 'Next race');
  assert.equal(between.track, 'Ice Canyon');
  assert.equal(between.timer, 'next race in 0:25');
  assert.equal(between.big, null, 'no big countdown between races');
});

test('Start now: after 10 s while filling, not in the last seconds; everyone must press', () => {
  assert.equal(startNowState(pub(), 9_999).show, false);
  const solo = startNowState(pub(), 10_000);
  assert.equal(solo.show, true);
  assert.equal(solo.label, 'Start now with bots');
  assert.equal(startNowState(pub(), 36_000).show, false, 'hidden once the big countdown runs');
  assert.equal(startNowState(pub({ phase: 'locked' }), 20_000).show, false);
  assert.equal(startNowState(pub({ phase: 'intermission' }), 20_000).show, false);
  const three = startNowState(pub({ humans: 3, startNow: 1, startNowMine: true }), 12_000);
  assert.equal(three.pressed, true);
  assert.equal(three.have, 1);
  assert.equal(three.need, 3);
  assert.match(three.hint, /1 \/ 3/);
  // my own press counts even before the server's count arrives
  assert.equal(startNowState(pub({ humans: 2, startNow: 0, startNowMine: true }), 12_000).have, 1);
});

test('vote: open between races until the vote deadline', () => {
  const p = pub({ phase: 'intermission', startAt: 25_000, voteUntil: 15_000, votes: { 'glacier-run': 1, 'ice-canyon': 2 }, nextTrack: 'ice-canyon', myVote: 'glacier-run' });
  const v = voteState(p, 0);
  assert.equal(v.open, true);
  assert.equal(v.leading, 'ice-canyon');
  assert.equal(v.mine, 'glacier-run');
  assert.equal(voteState(p, 15_001).open, false);
  assert.equal(voteState(pub(), 0).open, false, 'no vote while a new room fills');
});

test('menu line: N racing now', () => {
  assert.equal(statsLine(null), null);
  assert.equal(statsLine({ online: 30, racing: 23, publicRooms: 4, filling: 1 }), '23 racing now · 4 rooms');
  assert.equal(statsLine({ online: 3, racing: 0, publicRooms: 1, filling: 1 }), '3 online · 1 room');
  assert.match(statsLine({ online: 0, racing: 0, publicRooms: 0, filling: 0 })!, /Nobody racing/);
});

test('join with code: a bare code or a pasted invite link', () => {
  assert.equal(parseRoomCode('abc234'), 'ABC234');
  assert.equal(parseRoomCode('  K7QX-M2PA  '), 'K7QXM2PA');
  assert.equal(parseRoomCode('https://play.kasseal.com/?room=QW3RTY7'), 'QW3RTY7');
  assert.equal(parseRoomCode('https://play.kasseal.com/?nosw=1&room=qw3rty&x=1'), 'QW3RTY');
  assert.equal(parseRoomCode(''), null);
  assert.equal(parseRoomCode('no'), null);
  assert.equal(parseRoomCode('this is not a code'), null);
});

test('clock format', () => {
  assert.equal(fmtClock(24_000), '0:24');
  assert.equal(fmtClock(23_001), '0:24');
  assert.equal(fmtClock(61_000), '1:01');
  assert.equal(fmtClock(-5), '0:00');
});

test('long waits (60–90 s): the clock, the draining bar, the "starts sooner" line', () => {
  const p = pub({ humans: 2, startAt: 90_000, skipAt: 10_000 });
  const b = pubBanner(p, 'glacier-run', 0);
  assert.equal(b.timer, 'starts in 1:30');
  assert.match(b.sub!, new RegExp(`${BUSY_HUMANS} are here`));
  assert.equal(pubBanner(pub({ humans: BUSY_HUMANS, startAt: 90_000 }), 'glacier-run', 0).sub, null, 'gone once the room is busy');
  assert.equal(pubBanner(p, 'glacier-run', 75_000).sub, null, 'gone in the last 20 s');
  assert.equal(waitShare(90_000, 90_000), 1);
  assert.equal(waitShare(45_000, 90_000), 0.5);
  assert.equal(waitShare(0, 90_000), 0);
  assert.equal(waitShare(10, 0), 0);
});

test('Start now hint: counts down to the button, then a gentle nudge text', () => {
  const p = pub({ humans: 1, startAt: 60_000, skipAt: 10_000 });
  assert.equal(startNowState(p, 3_000).unlockIn, 7_000);
  assert.equal(startNowState(p, 10_000).unlockIn, null);
  assert.match(startNowState(p, 10_000).hint, /Don't want to wait/);
  assert.equal(startNowState(pub({ skipAt: Infinity }), 0).unlockIn, null, 'not offered: no countdown');
  assert.match(startNowState(pub({ humans: 3, startNow: 1 }), 12_000).hint, /everyone has to press it/);
});

test('join order: the front row of five fills first, then the back row', () => {
  assert.equal(FRONT_SEATS, 5);
  assert.deepEqual(ROW.slice(0, 5), [0, 0, 0, 0, 0]);
  assert.deepEqual(ROW.slice(5), [1, 1, 1, 1, 1]);
});

test('back row: up the moment the front row is full, down only when empty and fewer than five', () => {
  const seated = (n: number, at: number[] = []) => Array.from({ length: 10 }, (_, i) => (i < n || at.includes(i) ? {} : null));
  assert.equal(backRowWanted(seated(1)), false);
  assert.equal(backRowWanted(seated(4)), false);
  assert.equal(backRowWanted(seated(5)), true, 'the fifth seat fills: the row rises');
  assert.equal(backRowWanted(seated(7)), true);
  // fewer than five, but a seal still stands on the back row: it never sinks under a seal
  assert.equal(backRowWanted(seated(2, [6])), true);
  assert.equal(backRowWanted(seated(3)), false);
  assert.equal(riseEase(0), 0);
  assert.equal(riseEase(1), 1);
  assert.ok(riseEase(0.5) > 0.49 && riseEase(0.5) < 0.51);
  assert.ok(riseEase(0.1) < 0.1, 'a soft start');
});

test('bot count: the host picks 0..9, the race has humans + bots seats, humans push the latest bots aside', () => {
  assert.equal(MAX_BOTS, 9);
  assert.equal(DEFAULT_BOTS, 9, 'a new room fills to 10 as before');
  assert.equal(raceSeats(1, 1), 2, '1v1');
  assert.equal(raceSeats(1, 3), 4, '1 + 3 bots');
  assert.equal(raceSeats(2, 2), 4, '2 humans + 2 bots');
  assert.equal(raceSeats(1, 0), 1, 'solo');
  assert.equal(raceSeats(6, 9), 10);
  assert.equal(effectiveBots(8, 5), 2, 'only the free seats');
  assert.equal(effectiveBots(10, 9), 0);
  assert.equal(effectiveBots(1, -3), 0);
  // the stepper works from what stands now
  assert.equal(stepBots(8, 5, -1), 1, 'two stand, one fewer = 1');
  assert.equal(stepBots(8, 5, +1), 2, 'no more than the free seats');
  assert.equal(stepBots(1, 0, -1), 0);
  assert.equal(stepBots(1, 3, +1), 4);
  // the pedestals: humans first (front row first), then the bots that fit, newest dropped first
  const h = [player('a', 0), player('b', 1)];
  const all = withBots(h, 3);
  assert.deepEqual(all.map((p) => p.id), ['a', 'b', 'bot-1', 'bot-2', 'bot-3']);
  assert.ok(all.slice(2).every((p) => p.bot && p.ready));
  assert.deepEqual(all.map((p) => p.slot), [0, 1, 2, 3, 4]);
  const crowd = withBots(Array.from({ length: 8 }, (_, i) => player(`h${i}`, i)), 3);
  assert.deepEqual(crowd.filter((p) => p.bot).map((p) => p.id), ['bot-1', 'bot-2'], 'bot-3 (the newest) stepped aside');
  // re-applying never doubles them
  assert.equal(withBots(all, 3).length, 5);
  // the front row fills first: three humans + two bots seat the whole front row, the back row stays empty
  const e = lobbySpots(state(withBots([player('me', 0), player('x', 1), player('y', 2)], 2), 'me'));
  assert.equal(e.slice(0, 5).filter(Boolean).length, 5);
  assert.equal(e.slice(5).filter(Boolean).length, 0);
});

// ------------------------------------------------------------------ the back row's snow bursts (sounds)

test('the back row plays its rise and settle bursts once per rise, for every seat count', () => {
  for (let seated = 1; seated <= PEDESTALS; seated++) {
    const entries = Array.from({ length: PEDESTALS }, (_, i) => (i < seated ? {} : null));
    // the room fills after the lobby opened (bots added one by one): the scene's rise state, frame by frame
    const b = newRiseBursts();
    let backT = 0, riseAt = -1, rises = 0, settles = 0;
    const dt = 1 / 60;
    for (let f = 0; f < 60 * 20; f++) {
      const t = 1 + f * dt;
      const up = backRowWanted(entries);
      const was = backT;
      backT = up ? Math.min(1, backT + dt / RISE_S) : Math.max(0, backT - dt);
      if (was === 0 && backT > 0) riseAt = t;
      const due = riseBurstsDue(b, riseAt, up, backT);
      if (due.rise) rises++;
      if (due.settle) settles++;
    }
    const want = seated >= FRONT_SEATS ? 1 : 0;
    assert.equal(rises, want, `${seated} seated: rise bursts`);
    assert.equal(settles, want, `${seated} seated: settle bursts`);
  }
});

test('a second rise (the row sank, then filled again) plays both bursts again', () => {
  const b = newRiseBursts();
  assert.deepEqual(riseBurstsDue(b, -1, false, 0), { rise: false, settle: false }, 'no rise yet');
  assert.deepEqual(riseBurstsDue(b, 2, true, 0.1), { rise: true, settle: false });
  assert.deepEqual(riseBurstsDue(b, 2, true, 0.5), { rise: false, settle: false });
  assert.deepEqual(riseBurstsDue(b, 2, true, 1), { rise: false, settle: true });
  for (let i = 0; i < 100; i++) assert.deepEqual(riseBurstsDue(b, 2, true, 1), { rise: false, settle: false }, 'up and still: silent');
  assert.deepEqual(riseBurstsDue(b, 9, true, 0.05), { rise: true, settle: false });
  assert.deepEqual(riseBurstsDue(b, 9, true, 1), { rise: false, settle: true });
});
