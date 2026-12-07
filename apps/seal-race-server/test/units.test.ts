/** Room codes, tokens, the name filter, loadout allowlist and token buckets. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CODE_ALPHABET, CODE_LENGTH, DEFAULT_LOADOUT, checkName, normalizeRoomCode, sanitizeLoadout } from '@kasseal/seal-race-net';
import { newPlayerId, newRoomCode, newSeed, newToken, sameToken } from '../src/codes.ts';
import { KeyedLimiter, TokenBucket } from '../src/limits.ts';
import { parseClientMsg } from '../src/validate.ts';

test('room codes: 10 chars from the unambiguous alphabet, unique, not sequential, evenly spread', () => {
  const N = 20_000;
  const seen = new Set<string>();
  const counts = new Map<string, number>();
  let prev = '';
  let adjacent = 0;
  for (let i = 0; i < N; i++) {
    const c = newRoomCode();
    assert.equal(c.length, CODE_LENGTH);
    assert.ok(CODE_LENGTH >= 8);
    for (const ch of c) {
      assert.ok(CODE_ALPHABET.includes(ch), `bad char ${ch}`);
      counts.set(ch, (counts.get(ch) ?? 0) + 1);
    }
    assert.equal(normalizeRoomCode(c.toLowerCase()), c, 'codes are case-insensitive');
    if (prev && Math.abs(parseInt(c, 36) - parseInt(prev, 36)) <= 1) adjacent++;
    prev = c;
    seen.add(c);
  }
  assert.equal(seen.size, N, 'no repeats');
  assert.equal(adjacent, 0, 'never sequential');
  // every symbol near N*10/31 (chi-square, 30 dof: 99.9 % critical value ~ 59.7)
  const expect = (N * CODE_LENGTH) / CODE_ALPHABET.length;
  let chi = 0;
  for (const ch of CODE_ALPHABET) chi += ((counts.get(ch) ?? 0) - expect) ** 2 / expect;
  assert.ok(chi < 59.7, `chi-square ${chi.toFixed(1)}`);
  for (const bad of ['0', 'O', '1', 'I', 'L']) assert.ok(!CODE_ALPHABET.includes(bad));
});

test('normalizeRoomCode rejects junk', () => {
  for (const x of ['', 'ABC', 'ABCDEFGHJK1', 'ABCDEFGHJ0', 'ABCDEFGHJ!', 123, null]) assert.equal(normalizeRoomCode(x), null);
  assert.equal(normalizeRoomCode('  abcdefghjk '), 'ABCDEFGHJK');
});

test('tokens, ids and seeds', () => {
  const t = newToken();
  assert.ok(t.length >= 32);
  assert.notEqual(t, newToken());
  assert.ok(sameToken(t, t));
  assert.ok(!sameToken(t, newToken()));
  assert.ok(!sameToken(t, 'short'));
  assert.notEqual(newPlayerId(), newPlayerId());
  const s = newSeed();
  assert.ok(Number.isSafeInteger(s) && s >= 0 && s < 2 ** 31);
});

test('names: sanitised, 3-16 chars, allowed characters', () => {
  assert.deepEqual(checkName('  Flipper   Joe '), { ok: true, name: 'Flipper Joe' });
  assert.deepEqual(checkName('Seal_42'), { ok: true, name: 'Seal_42' });
  assert.deepEqual(checkName('ab'), { ok: false, reason: 'too-short' });
  assert.deepEqual(checkName('a'.repeat(17)), { ok: false, reason: 'too-long' });
  assert.deepEqual(checkName(''), { ok: false, reason: 'empty' });
  assert.deepEqual(checkName('   '), { ok: false, reason: 'empty' });
  assert.deepEqual(checkName(42), { ok: false, reason: 'empty' });
  assert.deepEqual(checkName('<script>'), { ok: false, reason: 'bad-chars' });
  assert.deepEqual(checkName('seal​king'), { ok: false, reason: 'bad-chars' });
  assert.deepEqual(checkName('Séal'), { ok: false, reason: 'bad-chars' });
  assert.deepEqual(checkName('---'), { ok: false, reason: 'bad-chars' });
  // NFKC folds full-width letters to ASCII
  assert.deepEqual(checkName('ＳＥＡＬ'), { ok: true, name: 'SEAL' });
});

test('names: profanity filter catches spacing and look-alikes, spares harmless words', () => {
  for (const bad of ['fuck', 'FuCk you', 'f.u.c.k', 'sh1t head', 'b1tch', 'a55', 'ass', 'n1gger', 'fuuuuck', 'Big Dick', 'c0ck']) {
    const r = checkName(bad);
    assert.equal(r.ok, false, bad);
    if (!r.ok) assert.equal(r.reason, 'profanity', bad);
  }
  for (const ok of ['Classic', 'Assassin', 'Grape', 'Peacock', 'Dickens', 'Glass Seal', 'Titan', 'Cocoa', 'Night Owl']) {
    assert.equal(checkName(ok).ok, true, ok);
  }
});

test('names: bot and staff impersonation is reserved', () => {
  for (const r of ['Bot 3', 'bot', 'BOT12', 'TEST BOT', 'Kasseal', 'kasseal team', 'Admin', 'Server', 'You', 'Host']) {
    const c = checkName(r);
    assert.equal(c.ok, false, r);
    if (!c.ok) assert.equal(c.reason, 'reserved', r);
  }
  assert.equal(checkName('Bottlenose').ok, true);
  assert.equal(checkName('Robot Seal').ok, true);
});

test('loadout: allowlist, defaults for missing fields, unknown refused', () => {
  assert.deepEqual(sanitizeLoadout(undefined), { ...DEFAULT_LOADOUT });
  assert.deepEqual(sanitizeLoadout({ bodyColor: 'coral' }), { ...DEFAULT_LOADOUT, bodyColor: 'coral' });
  assert.equal(sanitizeLoadout({ bodyColor: 'gold' }), null);
  assert.equal(sanitizeLoadout({ bodyColor: 'teal', hat: 'crown' }), null);
  assert.equal(sanitizeLoadout({ head: 5 }), null);
  assert.equal(sanitizeLoadout('teal'), null);
  assert.equal(sanitizeLoadout([1]), null);
});

test('token bucket and keyed limiter', () => {
  const b = new TokenBucket(3, 1000, 0);
  assert.ok(b.take(0) && b.take(0) && b.take(0));
  assert.ok(!b.take(0));
  assert.ok(!b.take(999));
  assert.ok(b.take(1000));
  const k = new KeyedLimiter(2, 60_000);
  assert.ok(k.take('a', 0) && k.take('a', 0));
  assert.ok(!k.take('a', 1));
  assert.ok(k.take('b', 1), 'separate keys');
  k.sweep(10 * 60_000);
  assert.equal(k.size, 0);
});

test('message parser accepts only well-formed messages', () => {
  assert.deepEqual(parseClientMsg('{"t":"ready","ready":true}'), { t: 'ready', ready: true });
  assert.deepEqual(parseClientMsg('{"t":"in","race":1,"i":[[1,200,2]]}'), { t: 'in', race: 1, i: [[1, 200, 2]] });
  for (const bad of [
    'nope', '[]', '{}', '{"t":"ready","ready":"yes"}', '{"t":"in","race":1,"i":[[1,2.5,2]]}', '{"t":"in","race":1,"i":[]}',
    '{"t":"settings","track":"moon"}', '{"t":"create","v":1,"name":5}', '{"t":"hack"}', '{"t":"ping","c":1.5}',
  ]) assert.equal(parseClientMsg(bad), null, bad);
  const many = JSON.stringify({ t: 'in', race: 1, i: Array.from({ length: 40 }, (_, i) => [i + 1, 300, 0]) });
  assert.equal(parseClientMsg(many), null, 'too many inputs in one message');
});
