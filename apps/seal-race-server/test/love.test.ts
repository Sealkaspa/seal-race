/**
 * The lobby "Kaspa Love" heart throw, now the emote picker's Heart: an older page's 'love' still works,
 * goes out as 'love' (with the start time) and follows the emote rules (back to back; only a flood is dropped).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { World, create, join } from './harness.ts';

const loves = (c: { inbox: { t: string }[] }) => c.inbox.filter((m) => m.t === 'love').length;

test('love: everyone in the lobby sees it; back to back; never during a race', () => {
  const w = new World();
  const a = w.client('1.1.1.1');
  const b = w.client('2.2.2.2');
  create(a, 'Alpha');
  w.run(100);
  join(b, a.room!.code, 'Bravo');
  w.run(100);
  const sentAt = w.now;
  a.now({ t: 'love' });
  w.run(50);
  assert.equal(loves(a), 1, 'the sender sees its own heart');
  assert.equal(loves(b), 1, 'the other player sees it');
  const m = b.inbox.find((x) => x.t === 'love') as { from: string; at?: number };
  assert.equal(m.from, a.me!.id);
  assert.equal(m.at, sentAt, 'the start time is the server time it arrived');
  // back to back: a second press at once goes out too
  a.now({ t: 'love' });
  w.run(50);
  assert.equal(loves(b), 2);
  // in a race (from the countdown on): nothing
  a.now({ t: 'ready', ready: true });
  b.now({ t: 'ready', ready: true });
  a.send({ t: 'start' });
  w.run(12_000);
  assert.ok(a.inbox.some((x) => x.t === 'raceLoad'), 'the race started');
  const before = loves(b);
  w.run(2000);
  a.now({ t: 'love' });
  w.run(100);
  assert.equal(loves(b), before);
});
