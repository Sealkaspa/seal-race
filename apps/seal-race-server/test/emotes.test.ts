/**
 * The emote picker: Heart / Fish Snack / Coin Flip. The server relays a player's emote to the room
 * (player id + emote id + start time), only in the lobby or after that player crossed the finish line. Back to back
 *: every emote goes out at once (the newest wins on each client); only a flood is dropped.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMOTE_COIN, EMOTE_FISH, EMOTE_FLOOD_BURST, EMOTE_FLOOD_RATE, EMOTE_HEART, EmoteFloodGuard } from '@kasseal/seal-race-net';
import { parseClientMsg } from '../src/validate.ts';
import { World, create, join } from './harness.ts';
import type { TestClient } from './harness.ts';

type Emote = { t: 'emote'; from: string; e: number; at: number };
const emotes = (c: TestClient) => c.inbox.filter((m) => m.t === 'emote') as unknown as Emote[];
const loves = (c: TestClient) => c.inbox.filter((m) => m.t === 'love').length;

function lobby(): { w: World; a: TestClient; b: TestClient } {
  const w = new World();
  const a = w.client('1.1.1.1');
  const b = w.client('2.2.2.2');
  create(a, 'Alpha');
  w.run(100);
  join(b, a.room!.code, 'Bravo');
  w.run(100);
  return { w, a, b };
}

test('emote: parsed only with a known emote id', () => {
  assert.deepEqual(parseClientMsg('{"t":"emote","e":1}'), { t: 'emote', e: 1 });
  assert.deepEqual(parseClientMsg('{"t":"emote","e":2}'), { t: 'emote', e: 2 });
  assert.deepEqual(parseClientMsg('{"t":"emote","e":0}'), { t: 'emote', e: 0 });
  for (const bad of ['{"t":"emote"}', '{"t":"emote","e":3}', '{"t":"emote","e":-1}', '{"t":"emote","e":1.5}', '{"t":"emote","e":"1"}']) {
    assert.equal(parseClientMsg(bad), null, bad);
  }
});

test('emote: everyone in the room gets player id + emote id + start time; the Heart goes out as love', () => {
  const { w, a, b } = lobby();
  const at = w.now;
  a.now({ t: 'emote', e: EMOTE_FISH });
  w.run(50);
  assert.deepEqual(emotes(b), [{ t: 'emote', from: a.me!.id, e: EMOTE_FISH, at }]);
  assert.equal(emotes(a).length, 1, 'the sender gets it too');
  // the Heart: as 'love', so older pages still see it
  b.now({ t: 'emote', e: EMOTE_HEART });
  w.run(50);
  assert.equal(loves(a), 1);
  assert.equal(emotes(a).length, 1);
});

test('emote: back to back, no cooldown: Fish, Coin, Heart inside 2 s all go out, in order', () => {
  const { w, a, b } = lobby();
  a.now({ t: 'emote', e: EMOTE_FISH });
  w.run(500);
  a.now({ t: 'emote', e: EMOTE_COIN });
  w.run(500);
  a.now({ t: 'love' });
  w.run(50);
  const got = b.inbox.filter((m) => m.t === 'emote' || m.t === 'love').map((m) => (m.t === 'love' ? EMOTE_HEART : (m as unknown as Emote).e));
  assert.deepEqual(got, [EMOTE_FISH, EMOTE_COIN, EMOTE_HEART]);
  // players are independent
  b.now({ t: 'emote', e: EMOTE_COIN });
  w.run(20);
  assert.equal(emotes(a).filter((m) => m.from === b.me!.id).length, 1);
});

test('emote: a flood is dropped silently (about 3 a second with a small burst per player); it refills', () => {
  const { w, a, b } = lobby();
  for (let i = 0; i < 20; i++) a.now({ t: 'emote', e: EMOTE_FISH });
  w.run(20);
  const first = emotes(b).length;
  assert.equal(first, EMOTE_FLOOD_BURST, 'the burst goes out, the rest is dropped');
  assert.equal(a.inbox.filter((m) => m.t === 'error').length, 0, 'silently');
  // a steady mash at 3 a second keeps going
  for (let i = 0; i < 6; i++) { w.run(1000 / EMOTE_FLOOD_RATE + 1); a.now({ t: 'emote', e: EMOTE_COIN }); }
  w.run(20);
  assert.equal(emotes(b).length, first + 6);
  // another player is not held up by a's flood
  b.now({ t: 'emote', e: EMOTE_FISH });
  w.run(20);
  assert.equal(emotes(a).filter((m) => m.from === b.me!.id).length, 1);
});

test('emote: never in a race until the player crosses the finish line; then it works', () => {
  const { w, a, b } = lobby();
  a.now({ t: 'ready', ready: true });
  b.now({ t: 'ready', ready: true });
  a.send({ t: 'start' });
  // the countdown: nothing
  w.run(200, 4, () => a.inbox.some((m) => m.t === 'raceLoad'));
  w.run(3000, 4, () => a.inbox.some((m) => m.t === 'raceStart'));
  assert.ok(a.inbox.some((m) => m.t === 'raceLoad'), 'the race is loading or counting down');
  a.now({ t: 'emote', e: EMOTE_FISH });
  a.now({ t: 'love' });
  w.run(50);
  assert.equal(emotes(b).length + loves(b), 0, 'the countdown');
  w.run(3000);
  const room = [...w.manager.rooms.values()][0]!;
  assert.equal(room.state, 'racing');
  a.now({ t: 'emote', e: EMOTE_COIN });
  w.run(50);
  assert.equal(emotes(b).length, 0, 'racing, not finished');
  // a crosses the line (the sim's finishTick): its emotes go out again; b (still racing) stays blocked
  const seatA = a.race!.you;
  const seatB = b.race!.you;
  (room.race!.state.seals[seatA] as { finishTick: number }).finishTick = room.race!.state.tick;
  a.now({ t: 'emote', e: EMOTE_COIN });
  b.now({ t: 'emote', e: EMOTE_FISH });
  w.run(50);
  assert.equal(emotes(b).filter((m) => m.from === a.me!.id && m.e === EMOTE_COIN).length, 1, 'finished: allowed');
  assert.equal(emotes(a).filter((m) => m.from === b.me!.id).length, 0, 'still racing: ignored');
  assert.ok(seatB >= 0);
});

test('EmoteFloodGuard: the bucket', () => {
  const g = new EmoteFloodGuard<string>(3, 5);
  for (let i = 0; i < 5; i++) assert.equal(g.take('p', 1000), true, `burst ${i}`);
  assert.equal(g.take('p', 1000), false, 'empty');
  assert.equal(g.take('q', 1000), true, 'per player');
  assert.equal(g.take('p', 1000 + 340), true, 'one back after a third of a second');
  assert.equal(g.take('p', 1000 + 340), false);
  assert.equal(g.take('p', 1000 + 340 + 10_000), true, 'refilled');
  g.forget('p');
  for (let i = 0; i < 5; i++) assert.equal(g.take('p', 0), true);
});
