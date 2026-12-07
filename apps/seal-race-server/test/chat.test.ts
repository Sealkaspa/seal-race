/**
 * Lobby chat: the filter (obfuscations, false positives, links, addresses,
 * seeds), validation, rate limits and auto-mutes, room scoping, chat off in a
 * race, the global switch, the host toggle, public quick-only mode and merges.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHAT_HISTORY, CHAT_MAX, PROTOCOL_VERSION, simFingerprint } from '@kasseal/seal-race-net';
import type { ChatLine, ServerMsg } from '@kasseal/seal-race-net';
import { cleanChat, filterChat } from '../src/chatFilter.ts';
import { loadChatConfig } from '../src/chat.ts';
import { loadPubConfig } from '../src/config.ts';
import type { ServerConfig } from '../src/config.ts';
import { parseClientMsg } from '../src/validate.ts';
import { World, create, join, queue, testConfig } from './harness.ts';
import type { TestClient } from './harness.ts';
import { stubRaces } from './stubRace.ts';

const sent = (s: string) => { const r = filterChat(s); return r.ok ? r.text : null; };
const reason = (s: string) => { const r = filterChat(s); return r.ok ? 'ok' : r.reason; };

// ---------------------------------------------------------------- the filter

test('filter: clean lines pass unchanged', () => {
  for (const s of ['gg wp', 'hello there', 'nice race!', 'one more on Ice Canyon?', 'hello world 🔥', 'v1.2 is out', 'e.g. this', '1.5x faster', 'I scored 1337']) {
    assert.equal(sent(s), s, s);
  }
});

test('filter: Scunthorpe-style words are not touched', () => {
  const ok = [
    'Scunthorpe united', 'my therapist says hi', 'assassin', 'classic', 'cocktail', 'Dickens', 'cumulative', 'Sussex', 'Essex', 'shiitake',
    'analysis', 'title', 'spicy', 'raccoon', 'skyscraper', 'grape', 'Matsushita', 'sniggering', 'pass the ball', 'button', 'Nigeria',
    'this hit was great', 'its hit or miss', 'Penistone', 'Arsenal', 'fire retardant', 'swanky', 'Hancock', 'cockpit', 'Fukushima',
    'Glacier Run is fun', 'bass guitar', 'peacock',
  ];
  for (const s of ok) assert.equal(sent(s), s, s);
});

test('filter: swearing is masked, also with leetspeak, look-alikes, spacing and repeats', () => {
  assert.equal(sent('fuck this'), 'f*** this');
  assert.equal(sent('fuuuuuck'), 'f*******');
  assert.equal(sent('sh1t'), 's***');
  assert.equal(sent('5h!t happens'), '5*** happens');
  assert.equal(sent('you a$$'), 'you a**');
  assert.equal(sent('b1tch'), 'b****');
  assert.equal(sent('fuсk'), 'f***', 'Cyrillic с');
  assert.equal(sent('fück'), 'f***', 'accent');
  assert.equal(sent('f u c k'), 'f * * *');
  assert.equal(sent('f.u.c.k off'), 'f.*.*.* off');
  assert.equal(sent('fu ck'), 'f* **');
  assert.equal(sent('he is a dick'), 'he is a d***');
  assert.equal(sent('shit shit'), 's*** ****');
  assert.equal(sent('what the f*ck'), 'what the f***');
  assert.equal(sent('f​uck'), 'f***', 'a zero-width space is removed first');
});

test('filter: slurs and hate block the whole line', () => {
  for (const s of ['n1gg3r', 'N I G G E R', 'nnniiigggeeerrr', 'kys', 'kill yourself', 'k y s', 'heil', 'f a g', 'faggot', 'you are a retard', 'n.i.g.g.a']) {
    assert.equal(reason(s), 'blocked', s);
  }
});

test('filter: links refused, including dot obfuscations', () => {
  for (const s of ['go to google.com', 'https://x.y', 'www.example.org', 'discord.gg/abc', 'join t.me/scam', 'example dot com', 'example (dot) com', 'example[.]io', 'claim at kasseal . com', '192.168.1.10', 'free.airdrop']) {
    assert.equal(reason(s), 'link', s);
  }
  for (const s of ['ok so what', 'the end.', 'lol...', 'gg.', 'wait.what']) assert.equal(reason(s), 'ok', s);
});

test('filter: wallet addresses refused', () => {
  for (const s of [
    'send to kaspa:qz0abcdefghijklmnopqrstuvwxyz0123456789abcdefghijklm', 'kaspatest:qz0abcdefghijklmnopq',
    '0x1234567890abcdef1234567890abcdef12345678', 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq', '7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV',
  ]) assert.equal(reason(s), 'address', s);
});

test('filter: seed phrases and private keys refused with the warning', () => {
  const seed = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
  assert.equal(reason(seed), 'seed');
  assert.equal(reason('1. abandon 2. ability 3. able 4. about 5. above 6. absent 7. absorb 8. abstract 9. absurd 10. abuse 11. access 12. accident'), 'seed');
  assert.equal(reason('ABANDON, ability, able, about, above, absent, absorb, abstract, absurd, abuse, access'), 'seed', '11 words');
  assert.equal(reason('a'.repeat(0) + 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'), 'seed', '64 hex: a private key');
  assert.equal(reason('xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi'), 'seed');
  assert.equal(reason('wow that last turn was crazy i almost fell off the ice bridge haha'), 'ok');
  assert.equal(reason('great race everyone thanks again nice track today seals rock'), 'ok');
});

test('filter: cleaning, length cap and empty lines', () => {
  assert.equal(cleanChat('  hi\n\tthere\u0000 '), 'hi there');
  assert.equal(cleanChat('ｇｇ'), 'gg', 'NFKC folds full-width letters');
  assert.equal(reason('   '), 'empty');
  assert.equal(reason('​​'), 'empty');
  assert.equal(reason('x'.repeat(CHAT_MAX)), 'ok');
  assert.equal(reason('x'.repeat(CHAT_MAX + 1)), 'too-long');
  assert.equal(reason('🔥'.repeat(CHAT_MAX)), 'ok', 'counted in characters, not UTF-16 units');
  assert.ok([...(sent('ź̂̃̄̅') ?? '')].length <= 3, 'piled-up accents are trimmed');
});

// ---------------------------------------------------------------- validation

test('validate: chat and quick messages', () => {
  assert.deepEqual(parseClientMsg('{"t":"chat","text":"hi"}'), { t: 'chat', text: 'hi' });
  assert.equal(parseClientMsg('{"t":"chat"}'), null);
  assert.equal(parseClientMsg('{"t":"chat","text":5}'), null);
  assert.equal(parseClientMsg(JSON.stringify({ t: 'chat', text: 'x'.repeat(601) })), null);
  assert.deepEqual(parseClientMsg('{"t":"quick","q":1}'), { t: 'quick', q: 1 });
  assert.deepEqual(parseClientMsg('{"t":"quick","e":0}'), { t: 'quick', e: 0 });
  assert.equal(parseClientMsg('{"t":"quick"}'), null);
  assert.equal(parseClientMsg('{"t":"quick","q":1,"e":1}'), null);
  assert.equal(parseClientMsg('{"t":"quick","q":-1}'), null);
  assert.equal(parseClientMsg('{"t":"quick","q":1.5}'), null);
  assert.deepEqual(parseClientMsg('{"t":"settings","chat":false}'), { t: 'settings', chat: false });
  assert.equal(parseClientMsg('{"t":"settings","chat":"no"}'), null);
});

test('config: SEAL_RACE_CHAT and SEAL_RACE_CHAT_PUBLIC', () => {
  assert.equal(loadChatConfig({}).enabled, true);
  assert.equal(loadChatConfig({}).publicMode, 'typed');
  assert.equal(loadChatConfig({ SEAL_RACE_CHAT: '0' }).enabled, false);
  assert.equal(loadChatConfig({ SEAL_RACE_CHAT_PUBLIC: 'quick' }).publicMode, 'quick');
  assert.equal(loadChatConfig({ SEAL_RACE_CHAT_PUBLIC: 'off' }).publicMode, 'off');
  assert.equal(loadChatConfig({ SEAL_RACE_CHAT_PUBLIC: 'nonsense' }).publicMode, 'typed');
});

// ---------------------------------------------------------------- in rooms

const lines = (c: TestClient): ChatLine[] => c.inbox.filter((m): m is Extract<ServerMsg, { t: 'chatMsg' }> => m.t === 'chatMsg').map((m) => m.line);
const said = (c: TestClient) => lines(c).filter((l) => !l.sys).map((l) => l.text || `q${l.q ?? ''}e${l.e ?? ''}`);
const refused = (c: TestClient) => c.last('chatRefused')?.reason;

function world(over: Partial<ServerConfig> = {}, raceMs = 30_000): World {
  return new World(testConfig({ joinBurst: 1000, createBurst: 1000, ...over }), () => 12345, stubRaces(raceMs));
}

function privateRoom(w: World, n: number): TestClient[] {
  const cs = Array.from({ length: n }, (_, i) => w.client(`10.9.0.${i + 1}`));
  create(cs[0]!, 'Alpha');
  for (let i = 1; i < n; i++) join(cs[i]!, cs[0]!.room!.code, ['Bravo', 'Charlie', 'Delta', 'Echo'][i - 1]!);
  return cs;
}

test('room chat: lines reach everyone in the room and nobody outside it', () => {
  const w = world();
  const [a, b] = privateRoom(w, 2);
  const [x] = privateRoom(w, 1);
  a!.now({ t: 'chat', text: 'hi all' });
  assert.deepEqual(said(a!), ['hi all']);
  assert.deepEqual(said(b!), ['hi all']);
  assert.deepEqual(said(x!), [], 'another room hears nothing');
  const l = lines(b!).find((v) => v.text === 'hi all')!;
  assert.equal(l.from, a!.me!.id);
  assert.equal(l.name, 'Alpha');
  b!.now({ t: 'quick', q: 1 });
  b!.now({ t: 'quick', e: 2 });
  assert.deepEqual(said(a!), ['hi all', 'q1e', 'qe2']);
  assert.equal(a!.room!.chat, 'typed');
  assert.equal(w.manager.metrics.chatMessages.get({ kind: 'typed', room: 'private' }), 1);
  assert.equal(w.manager.metrics.chatMessages.get({ kind: 'emote', room: 'private' }), 1);
  // not in a room: the usual error
  const lone = w.client('10.9.9.9');
  lone.now({ t: 'chat', text: 'anyone?' });
  assert.equal(lone.last('error')!.code, 'not-in-room');
});

test('room chat: joins and leaves are system lines; a newcomer gets the last lines', () => {
  const w = world();
  const [a, b] = privateRoom(w, 2);
  assert.ok(lines(a!).some((l) => l.sys === 'joined' && l.name === 'Bravo'));
  a!.now({ t: 'chat', text: 'welcome' });
  const c = w.client('10.9.1.1');
  join(c, a!.room!.code, 'Charlie');
  const h = c.last('chatHistory')!;
  assert.ok(h.lines.some((l) => l.text === 'welcome'), 'history carries the earlier lines');
  b!.now({ t: 'leave' });
  assert.ok(lines(a!).some((l) => l.sys === 'left' && l.name === 'Bravo'));
  // history is bounded
  for (let i = 0; i < CHAT_HISTORY + 10; i++) { w.now += 1_100; a!.now({ t: 'chat', text: `line ${i}` }); }
  const d = w.client('10.9.1.2');
  join(d, a!.room!.code, 'Delta');
  assert.equal(d.last('chatHistory')!.lines.length, CHAT_HISTORY);
});

test('rate limit: burst 3, then one a second; a repeat is dropped; spam auto-mutes, escalating', () => {
  const w = world();
  const [a, b] = privateRoom(w, 2);
  for (const t of ['one', 'two', 'three', 'four']) a!.now({ t: 'chat', text: t });
  assert.deepEqual(said(b!), ['one', 'two', 'three']);
  assert.equal(refused(a!), 'rate');
  w.now += 1_000;
  a!.now({ t: 'chat', text: 'five' });
  assert.deepEqual(said(b!).at(-1), 'five');
  w.now += 1_000;
  a!.now({ t: 'chat', text: 'five' });
  assert.equal(refused(a!), 'duplicate');
  // keep spamming: strikes reach the limit and typing is muted for 30 s
  for (let i = 0; i < 6; i++) a!.now({ t: 'chat', text: `spam ${i}` });
  assert.equal(refused(a!), 'muted');
  assert.ok(a!.last('chatRefused')!.for! > 25_000 && a!.last('chatRefused')!.for! <= 30_000);
  assert.equal(w.manager.metrics.chatMutes.get(), 1);
  const before = said(b!).length;
  w.now += 10_000;
  a!.now({ t: 'chat', text: 'still muted?' });
  assert.equal(refused(a!), 'muted');
  assert.equal(said(b!).length, before);
  // a new name in a new room does not escape the mute (it follows the address)
  a!.now({ t: 'leave' });
  create(a!, 'Newname');
  a!.now({ t: 'chat', text: 'hello again' });
  assert.equal(refused(a!), 'muted');
  // after the mute: chat again; a second round of spam mutes for 2 min
  w.now += 25_000;
  join(a!, b!.room!.code, 'Alpha');
  a!.now({ t: 'chat', text: 'sorry' });
  assert.equal(said(b!).at(-1), 'sorry');
  for (let i = 0; i < 8; i++) a!.now({ t: 'chat', text: `again ${i}` });
  assert.equal(refused(a!), 'muted');
  assert.ok(a!.last('chatRefused')!.for! > 100_000);
  // the other player was never affected
  b!.now({ t: 'chat', text: 'calm down' });
  assert.equal(said(a!).at(-1), 'calm down');
});

test('blocked lines never reach the room and count toward a mute; masked ones do', () => {
  const w = world();
  const [a, b] = privateRoom(w, 2);
  a!.now({ t: 'chat', text: 'visit scam.io' });
  assert.equal(refused(a!), 'link');
  a!.now({ t: 'chat', text: 'k y s' });
  assert.equal(refused(a!), 'blocked');
  a!.now({ t: 'chat', text: 'abandon ability able about above absent absorb abstract absurd abuse access accident' });
  assert.equal(refused(a!), 'seed');
  assert.deepEqual(said(b!), []);
  a!.now({ t: 'chat', text: 'oh shit' });
  assert.deepEqual(said(b!), ['oh s***']);
  assert.equal(w.manager.metrics.chatRefused.get({ reason: 'blocked' }), 1);
  assert.equal(w.manager.metrics.chatMasked.get(), 1);
  a!.now({ t: 'chat', text: 'free.airdrop now' }); // a fourth strike: auto-mute
  a!.now({ t: 'chat', text: 'ok' });
  assert.equal(refused(a!), 'muted');
});

test('chat is off for players in a race; spectators of a private room can still talk', () => {
  const w = world();
  const [a, b] = privateRoom(w, 2);
  a!.now({ t: 'ready', ready: true });
  b!.now({ t: 'ready', ready: true });
  a!.now({ t: 'start' });
  assert.ok(a!.last('raceLoad'));
  const late = w.client('10.9.2.1');
  join(late, a!.room!.code, 'Late');
  a!.now({ t: 'chat', text: 'mid race' });
  assert.equal(refused(a!), 'in-race');
  a!.now({ t: 'quick', q: 0 });
  assert.equal(refused(a!), 'in-race');
  late.now({ t: 'chat', text: 'go go go' });
  assert.equal(said(a!).at(-1), 'go go go', 'racers get it (shown after the race)');
  w.run(40_000, 100, () => a!.room?.state === 'lobby' && !!a!.last('raceEnd'));
  a!.now({ t: 'chat', text: 'gg' });
  assert.equal(said(b!).at(-1), 'gg');
});

test('host toggle: typing off in a private room (quick chat stays); only the host may switch it', () => {
  const w = world();
  const [a, b] = privateRoom(w, 2);
  b!.now({ t: 'settings', chat: false });
  assert.equal(b!.last('error')!.code, 'not-host');
  a!.now({ t: 'settings', chat: false });
  assert.equal(b!.room!.chat, 'quick');
  assert.ok(lines(b!).some((l) => l.sys === 'typing-off'));
  b!.now({ t: 'chat', text: 'hello' });
  assert.equal(refused(b!), 'typing-off');
  b!.now({ t: 'quick', q: 0 });
  assert.equal(said(a!).at(-1), 'q0e');
  a!.now({ t: 'settings', chat: true });
  assert.equal(b!.room!.chat, 'typed');
  w.now += 2_000;
  b!.now({ t: 'chat', text: 'hello' });
  assert.equal(said(a!).at(-1), 'hello');
});

test('SEAL_RACE_CHAT=0: chat off everywhere; SEAL_RACE_CHAT_PUBLIC=quick: presets only in public rooms', () => {
  const off = world({ chat: loadChatConfig({ SEAL_RACE_CHAT: '0' }) });
  const [a, b] = privateRoom(off, 2);
  assert.equal(a!.room!.chat, 'off');
  a!.now({ t: 'chat', text: 'hi' });
  assert.equal(refused(a!), 'off');
  a!.now({ t: 'quick', q: 0 });
  assert.deepEqual(said(b!), []);
  assert.equal(b!.count('chatHistory'), 0);
  assert.equal(lines(a!).length, 0, 'no system lines either');

  const q = world({ chat: loadChatConfig({ SEAL_RACE_CHAT_PUBLIC: 'quick' }) });
  const p1 = q.client('10.8.0.1');
  const p2 = q.client('10.8.0.2');
  queue(p1, 'Pia');
  queue(p2, 'Pete');
  assert.equal(p1.room!.code, p2.room!.code);
  assert.equal(p1.room!.chat, 'quick');
  p1.now({ t: 'chat', text: 'hello' });
  assert.equal(refused(p1), 'typing-off');
  p1.now({ t: 'quick', e: 0 });
  assert.equal(said(p2).at(-1), 'qe0');
  // private rooms keep typing
  const [c] = privateRoom(q, 1);
  assert.equal(c!.room!.chat, 'typed');
});

test('merge: the moved group keeps its lines, the new room gets a "moved in" line, the old room\'s lines go', () => {
  const PUB = loadPubConfig({});
  const w = world();
  const a = [w.client('10.7.0.1'), w.client('10.7.0.2')];
  for (const [i, c] of a.entries()) queue(c, `Ann ${i + 1}`);
  const oldCode = a[0]!.room!.code;
  a[0]!.now({ t: 'chat', text: 'before the race' });
  w.run(a[0]!.room!.pub!.startAt - w.now + 2_000, 100);
  const b = Array.from({ length: 5 }, (_, i) => { const c = w.client(`10.7.1.${i + 1}`); queue(c, `Bob ${i + 1}`); return c; });
  assert.notEqual(b[0]!.room!.code, oldCode);
  b[0]!.now({ t: 'chat', text: 'bobs here' });
  w.run(300_000, 100, () => a[0]!.room?.pub?.phase === 'intermission');
  w.run(PUB.mergeDelayMs + 400, 100);
  assert.equal(a[0]!.room!.code, b[0]!.room!.code, 'merged');
  const h = a[1]!.last('chatHistory')!;
  const texts = h.lines.map((l) => l.text);
  assert.ok(texts.includes('before the race') && texts.includes('bobs here'), 'both rooms\' lines, by time');
  assert.equal(h.lines.at(-1)!.sys, 'merged', 'the movers see "moved to a bigger room"');
  const moved = lines(b[1]!).find((l) => l.sys === 'moved-in')!;
  assert.equal(moved.n, 2);
  assert.ok(!lines(b[1]!).some((l) => l.text === 'before the race'), 'the room that stayed is not flooded with old lines');
  a[0]!.now({ t: 'chat', text: 'hi bobs' });
  assert.equal(said(b[4]!).at(-1), 'hi bobs');
});

test('closing a room drops its lines; senders are forgotten after a quiet minute', () => {
  const w = world();
  const [a] = privateRoom(w, 1);
  a!.now({ t: 'chat', text: 'echo' });
  const code = a!.room!.code;
  a!.now({ t: 'leave' });
  assert.equal(w.manager.rooms.has(code), false);
  assert.equal(w.manager.chat.senderCount, 1);
  w.now += 120_000;
  w.manager.chat.sweep(w.now);
  assert.equal(w.manager.chat.senderCount, 0);
  // the same code (if it ever came back) starts empty: the new room's history is empty
  create(a!, 'Alpha');
  assert.deepEqual(a!.last('chatHistory')!.lines, []);
});

test('a resume gets the history again', () => {
  const w = world();
  const [a, b] = privateRoom(w, 2);
  a!.now({ t: 'chat', text: 'before the drop' });
  b!.drop();
  b!.reconnect();
  w.settle();
  assert.ok(b!.last('chatHistory')!.lines.some((l) => l.text === 'before the drop'));
  assert.equal(b!.last('joined')!.resumed, true);
  void PROTOCOL_VERSION; void simFingerprint;
});
