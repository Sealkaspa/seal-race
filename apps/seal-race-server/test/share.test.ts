/**
 * Share cards: the race card after every race and the outfit card from the Shop. Codes are random keys to the
 * server's own rows; cards draw only from those rows and the shop tables (never a client's figures), only owned items,
 * never an address; rows expire after 90 days. Everything on mocks.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadIdentityConfig } from '../src/identity/config.ts';
import type { IdentityConfig } from '../src/identity/config.ts';
import { NameLookup } from '../src/identity/names.ts';
import { Identity } from '../src/identity/service.ts';
import { IdentityStore } from '../src/identity/store.ts';
import { CardCache, clip, esc, fitCardSvg, fitCountLine, kaspaLine, layersOf, pageHtml, raceCardSvg, RenderBudget } from '../src/share/cards.ts';
import { ShareCards } from '../src/share/service.ts';
import { CODE_RE, SHARE_TTL_MS } from '../src/share/store.ts';
import { netConfig } from '@kasseal/seal-race-net';
import type { RaceResults, ResultRow } from '@kasseal/seal-race-net';
import { createRace } from '@kasseal/seal-race-sim';
import { World, create, join } from './harness.ts';
import { signKaspaMessage, testKey } from './identity-keys.ts';

const ORIGIN = 'https://play.kasseal.com';
const alice = testKey(1);
const bob = testKey(2);
const KAS = 100_000_000n;
const BOT_UA = 'Mozilla/5.0 (compatible; Twitterbot/1.0)';
const PNG_MAGIC = '89504e470d0a1a0a';

function cfg(over: Partial<IdentityConfig> = {}): IdentityConfig {
  return { ...loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'testnet-10' }), secret: Buffer.alloc(32, 3), dataDir: '', kassealApi: '', shopAddress: testKey(99).address, ...over };
}

function identityAt(clock: () => number, over: Partial<IdentityConfig> = {}): Identity {
  return new Identity(cfg(over), [ORIGIN], { clock, names: new NameLookup('', fetch, clock) });
}

function token(id: Identity, k = alice): string {
  const c = id.sessions.challenge({ address: k.address }, ORIGIN);
  return id.sessions.open({ address: k.address, nonce: c.nonce, expiresMs: c.expiresMs, signature: signKaspaMessage(k, c.message) }, ORIGIN).token;
}

let txn = 0;
function buy(id: Identity, address: string, itemId: string, sompi: bigint, at = 1e12): void {
  assert.ok(id.store.addPurchase({ txid: (++txn).toString(16).padStart(64, '0'), address, itemId, sompi, at }));
}

function row(over: Partial<ResultRow>): ResultRow {
  return { place: 1, seat: 0, name: 'x', id: null, isBot: false, finishTick: 5000, timeMs: 84_000, fish: 3, coins: 10, loadout: null, dnf: false, auto: false, splitsMs: [], ...over };
}

const LOOK = { bodyColor: 'galaxy', head: 'crown', neck: 'scarf', face: 'goggles', body: 'none', trail: 'teal', emote: 'wave' };

function results(rows: ResultRow[], track: RaceResults['track'] = 'ice-canyon'): RaceResults {
  return { raceNo: 1, track, finishHash: 'h', endTick: 6000, rows };
}

async function withHttp(id: Identity, fn: (base: string) => Promise<void>): Promise<void> {
  // the game server's routing (server.ts): /r/ and /f/ to the share cards, /play/ to identity
  const srv = createServer((req, res) => {
    const p = (req.url ?? '').split('?')[0]!;
    const h = p.startsWith('/r/') || p.startsWith('/f/') ? id.share.http(req, res, '127.0.0.1') : id.http(req, res, '127.0.0.1');
    void h.then((ok) => { if (!ok) { res.writeHead(404); res.end(); } });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  try {
    await fn(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
}

// ---------------------------------------------------------------- race rows

test('race card: one row per human from the server results (bots and AFK rows get none); figures as recorded', () => {
  const id = identityAt(() => 1e12);
  buy(id, alice.address, 'crown-head', 100n * KAS);
  buy(id, alice.address, 'galaxy-body', 100n * KAS);
  const res = results([
    row({ seat: 0, place: 2, timeMs: 81_400, name: 'ignored', loadout: LOOK, chain: { tx: 71, moves: 71, feeSompi: '17000000', avgMs: 900, matched: true } }),
    row({ seat: 1, place: 1, timeMs: 80_000, name: 'Bravo' }),
    row({ seat: 2, place: 3, auto: true }),
    row({ seat: 3, place: 4, isBot: true }),
  ]);
  const codes = id.share.raceEnded(res, [{ seat: 0, address: alice.address }, { seat: 1, address: null }, { seat: 2, address: null }], new Set([0]), new Map([[0, 3]]));
  assert.deepEqual([...codes.keys()].sort(), [0, 1]);
  for (const c of codes.values()) assert.match(c, CODE_RE);
  assert.notEqual(codes.get(0), codes.get(1));
  const a = id.share.raceInput(codes.get(0)!)!;
  assert.deepEqual([a.place, a.field, a.timeMs, a.pb, a.combo, a.trackName], [2, 4, 81_400, true, 3, 'Ice Canyon']);
  assert.deepEqual(a.chain, { moves: 71, tx: 71, feeSompi: 17_000_000n });
  assert.equal(kaspaLine(a.chain!), '71 moves · 71 Kaspa transactions · 0.17 KAS paid to miners');
  assert.equal(a.donatedSompi, 200n * KAS);
  // owned items only: alice owns the crown and Galaxy, and everyone has the Racing Scarf (the free starter item);
  // not the goggles (worn on free try-on)
  assert.deepEqual(a.outfit, { bodyColor: 'galaxy', head: 'crown', neck: 'scarf' });
  // a signed-in racer's name is never their address (no Kaspa or profile name yet: no name at all)
  assert.equal(a.name, null);
  const b = id.share.raceInput(codes.get(1)!)!;
  assert.deepEqual([b.name, b.place, b.chain, b.donatedSompi, b.pb], ['Bravo', 1, null, 0n, false]);
});

test('race card: the Kaspa line only when the race was on chain; DNF shows no time and no PB', () => {
  const id = identityAt(() => 1e12);
  const codes = id.share.raceEnded(results([row({ seat: 0, place: 7, dnf: true, timeMs: null, finishTick: null })]), [{ seat: 0, address: null }], new Set([0]), new Map());
  const r = id.share.raceInput(codes.get(0)!)!;
  assert.equal(r.chain, null);
  assert.equal(r.timeMs, null);
  const svg = raceCardSvg({ ...r, pb: true })(() => null);
  assert.ok(!svg.includes('Kaspa transactions'));
  assert.ok(!svg.includes('PERSONAL BEST'), 'a DNF is never a personal best');
  assert.ok(svg.includes('Did not finish'));
  assert.ok(!svg.includes('Donated'), 'no donation line at 0');
});

test('race card: PERSONAL BEST comes from the leaderboard best before this race', () => {
  const id = identityAt(() => Date.UTC(2026, 11, 5));
  const humans = [{ seat: 0, id: 'a', address: alice.address, ip: '1.1.1.1', inputs: 50 }];
  const state = createRace(netConfig({ track: 'glacier-run', seed: 1, seats: 10, bots: [1, 2, 3, 4, 5, 6, 7, 8, 9] }));
  const first = id.raceEnded(results([row({ seat: 0, timeMs: 84_000 })], 'glacier-run'), humans, state, false);
  assert.deepEqual([...first], [0], 'a first finish is a personal best');
  assert.deepEqual([...id.raceEnded(results([row({ seat: 0, timeMs: 85_000 })], 'glacier-run'), humans, state, false)], [], 'slower: not');
  assert.deepEqual([...id.raceEnded(results([row({ seat: 0, timeMs: 83_500 })], 'glacier-run'), humans, state, false)], [0], 'faster: yes');
});

// ---------------------------------------------------------------- donation total

test('donation: the sum of the shop payments; Locker items at list price (a set at the set price); 0 = no line', () => {
  const store = new IdentityStore('');
  let chain: string[] = [];
  const share = new ShareCards({ store, names: new NameLookup('', fetch, () => 1e12), publicUrl: ORIGIN, clock: () => 1e12, chainOwned: () => chain, inlineRender: true });
  assert.equal(share.donatedSompi(alice.address), 0n);
  store.addPurchase({ txid: 'a'.repeat(64), address: alice.address, itemId: 'crown-head', sompi: 100n * KAS, at: 1 });
  store.addPurchase({ txid: 'b'.repeat(64), address: alice.address, itemId: 'scarf-neck', sompi: 150n * KAS + 5n, at: 2 }); // paid a little more
  store.addPurchase({ txid: 'c'.repeat(64), address: bob.address, itemId: 'crown-head', sompi: 100n * KAS, at: 3 });
  assert.equal(share.donatedSompi(alice.address), 250n * KAS + 5n);
  // the Shop contract: Locker items not bought by payment, at list price; the Sutton set at its set price (1,000)
  chain = ['crown-head', 'fedora-head', 'glasses-face'];
  assert.equal(share.donatedSompi(alice.address), 250n * KAS + 5n + 1000n * KAS, 'the crown is not counted twice');
  assert.equal(fitCardSvg({ name: 'A', outfit: { bodyColor: 'teal' }, lines: [], ownedCount: 2, donatedSompi: 250n * KAS, host: 'play.kasseal.com' })(() => null).includes('Donated 250 KAS to the Kaspa dollar · 2 items'), true);
  assert.equal(fitCountLine({ ownedCount: 1, donatedSompi: 0n }), '1 item in the Locker');
  assert.equal(fitCountLine({ ownedCount: 0, donatedSompi: 0n }), '', 'nothing owned, nothing given: no line');
  store.close();
});

// ---------------------------------------------------------------- outfit links

test('fit card: owned items only (unowned values are dropped, try-on off); same outfit, same code; the figures are the player\'s', () => {
  const id = identityAt(() => 1e12);
  buy(id, alice.address, 'crown-head', 100n * KAS);
  buy(id, alice.address, 'sutton-package', 150n * KAS);
  buy(id, bob.address, 'beanie-head', 100n * KAS);
  const a = id.share.shareFit(alice.address, { outfit: { bodyColor: 'galaxy', head: 'crown', face: 'glasses', neck: 'kaspa-chain' } });
  assert.match(a.code, CODE_RE);
  assert.equal(a.url, `${ORIGIN}/f/${a.code}`);
  const f = id.share.fitInput(a.code)!;
  assert.deepEqual(f.outfit, { bodyColor: 'teal', head: 'crown', face: 'glasses' }, 'Galaxy and the chain are not hers');
  assert.deepEqual(f.lines.map((l) => l.name), ['Teal', 'Ice Crown', 'Round Glasses']);
  assert.equal(f.ownedCount, 3, 'the set counts its two items');
  assert.equal(f.donatedSompi, 250n * KAS);
  assert.equal(id.share.shareFit(alice.address, { outfit: { bodyColor: 'teal', head: 'crown', face: 'glasses' } }).code, a.code, 'the same outfit reuses its link');
  // bob cannot make a card with alice's figures: the body carries no address or totals that count
  const b = id.share.shareFit(bob.address, { outfit: { head: 'crown', bodyColor: 'teal' }, address: alice.address, donatedSompi: '999', owned: ['crown-head'] });
  const fb = id.share.fitInput(b.code)!;
  assert.deepEqual([fb.outfit, fb.donatedSompi, fb.ownedCount], [{ bodyColor: 'teal' }, 100n * KAS, 1]);
  assert.notEqual(b.code, a.code);
});

test('fit card: with free try-on on, the card draws what the player wears (as the race does); figures stay the player\'s', () => {
  const id = identityAt(() => 1e12, { tryOn: true });
  buy(id, alice.address, 'crown-head', 100n * KAS);
  const { code } = id.share.shareFit(alice.address, { outfit: { bodyColor: 'galaxy', head: 'crown', neck: 'kaspa-chain' } });
  const f = id.share.fitInput(code)!;
  assert.deepEqual(f.outfit, { bodyColor: 'galaxy', head: 'crown', neck: 'kaspa-chain' });
  assert.equal(f.donatedSompi, 100n * KAS, 'the donation counts real purchases only');
});

test('fit card: an item no longer owned is not drawn (checked when the card is drawn)', () => {
  const id = identityAt(() => 1e12);
  buy(id, alice.address, 'crown-head', 100n * KAS);
  const { code } = id.share.shareFit(alice.address, { outfit: { bodyColor: 'teal', head: 'crown' } });
  assert.equal(id.share.fitInput(code)!.outfit.head, 'crown');
  id.store.db.prepare('DELETE FROM purchases WHERE address = ?').run(alice.address);
  assert.equal(id.share.fitInput(code)!.outfit.head, undefined);
});

// ---------------------------------------------------------------- codes and expiry

test('codes: forged, malformed and unknown codes find nothing; rows expire after 90 days and are pruned', () => {
  let now = 1e12;
  const id = identityAt(() => now);
  const codes = id.share.raceEnded(results([row({ seat: 0 })]), [{ seat: 0, address: null }], new Set(), new Map());
  const code = codes.get(0)!;
  const fit = id.share.shareFit(alice.address, { outfit: {} }).code;
  for (const bad of ['', 'x', `${code}x`, code.slice(0, 9), "' OR 1=1 --", '../../etc', code.toLowerCase() === code ? code.toUpperCase() : code.toLowerCase()]) {
    assert.equal(id.share.raceInput(bad), null, bad);
    assert.equal(id.share.fitInput(bad), null, bad);
  }
  assert.equal(id.share.fitInput(code), null, 'a race code is not a fit code');
  assert.equal(id.share.raceInput(fit), null, 'a fit code is not a race code');
  now += SHARE_TTL_MS - 1;
  assert.ok(id.share.raceInput(code));
  now += 2;
  assert.equal(id.share.raceInput(code), null, 'expired after 90 days');
  assert.equal(id.share.fitInput(fit), null);
  assert.deepEqual(id.share.store.counts(), { races: 1, fits: 1 }, 'still stored until pruned');
  assert.equal(id.share.store.prune(), 2);
  assert.deepEqual(id.share.store.counts(), { races: 0, fits: 0 });
  // a write an hour later prunes by itself
  id.share.raceEnded(results([row({ seat: 0 })]), [{ seat: 0, address: null }], new Set(), new Map());
  now += SHARE_TTL_MS + 3_600_000;
  id.share.raceEnded(results([row({ seat: 0 })]), [{ seat: 0, address: null }], new Set(), new Map());
  assert.deepEqual(id.share.store.counts(), { races: 1, fits: 0 });
});

// ---------------------------------------------------------------- text safety

test('names: escaped for SVG and HTML, controls dropped, length capped; never an address', () => {
  const evil = '<script>alert(1)</script>&"\'‮\u0007';
  assert.equal(esc('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
  assert.equal([...clip('x'.repeat(80), 22)].length, 22);
  assert.ok(!clip(evil, 40).includes('‮'), 'bidi overrides dropped');
  const svg = raceCardSvg({ name: evil, track: 'ice-canyon', trackName: 'Ice Canyon', place: 2, field: 10, timeMs: 81_400, pb: false, combo: 0, outfit: { bodyColor: 'teal' }, chain: null, donatedSompi: 0n, host: 'play.kasseal.com' })(() => null);
  assert.ok(!svg.includes('<script'), 'no raw markup from a name');
  assert.ok(svg.includes('&lt;script&gt;'));
  const fit = fitCardSvg({ name: evil, outfit: { bodyColor: 'teal' }, lines: [{ name: '<b>', slot: 'Head' }], ownedCount: 0, donatedSompi: 0n, host: 'play.kasseal.com' })(() => null);
  assert.ok(!fit.includes('<script') && !fit.includes('<b>'));
  const html = pageHtml({ title: evil, description: evil, image: 'https://x/a.png?"><x', url: 'https://x/r/a', play: 'https://x/' });
  assert.ok(!html.includes('<script') && !html.includes('"><x'));
  // a guest name in a race row is drawn escaped; a signed-in racer's short address never is
  const id = identityAt(() => 1e12);
  const codes = id.share.raceEnded(results([row({ seat: 0, name: evil }), row({ seat: 1, place: 2, name: 'kaspatest:qq…abcd' })]), [{ seat: 0, address: null }, { seat: 1, address: alice.address }], new Set(), new Map());
  assert.equal(id.share.raceInput(codes.get(0)!)!.name, evil);
  assert.equal(id.share.raceInput(codes.get(1)!)!.name, null);
});

test('layers: the goggles sit on the forehead without a hat and over the eyes under one; nothing unknown is drawn', () => {
  assert.deepEqual(layersOf({ bodyColor: 'teal', face: 'goggles' }), ['goggles-up']);
  assert.deepEqual(layersOf({ bodyColor: 'teal', face: 'goggles', head: 'beanie', neck: 'scarf' }), ['scarf', 'goggles', 'beanie']);
  assert.deepEqual(layersOf({ bodyColor: 'teal', head: '../../secret', neck: 'none' }), []);
});

// ---------------------------------------------------------------- cache and budget

test('cache and budget: rendered cards are kept (bounded by count and bytes); new draws are rate-limited', async () => {
  let now = 0;
  const c = new CardCache({ ttlMs: 1000, maxItems: 3, maxBytes: 250, clock: () => now });
  for (const k of ['a', 'b', 'c', 'd']) await c.put(k, Promise.resolve(Buffer.alloc(100)));
  assert.equal(c.peek('a'), null, 'the oldest goes first');
  assert.ok(c.size <= 3 && c.bytes <= 250);
  assert.ok(c.peek('d'));
  now += 1001;
  assert.equal(c.peek('d'), null, 'stale');
  await c.put('x', Promise.reject(new Error('boom'))).catch(() => {});
  assert.equal(c.peek('x'), null, 'a failed render is not kept');
  let t = 0;
  const b = new RenderBudget(2, 3, () => t);
  assert.deepEqual([b.take(), b.take(), b.take(), b.take()], [true, true, true, false]);
  t += 500;
  assert.equal(b.take(), true);
});

// ---------------------------------------------------------------- HTTP

test('http: /r/<code> gives bots the card tags and sends people into the game; the PNG is drawn from the record', async () => {
  const id = identityAt(Date.now);
  buy(id, alice.address, 'crown-head', 250n * KAS);
  const codes = id.share.raceEnded(results([row({ seat: 0, place: 2, timeMs: 81_400, loadout: LOOK })]), [{ seat: 0, address: alice.address }], new Set([0]), new Map([[0, 2]]));
  const code = codes.get(0)!;
  await withHttp(id, async (base) => {
    const bot = await fetch(`${base}/r/${code}`, { headers: { 'user-agent': BOT_UA }, redirect: 'manual' });
    assert.equal(bot.status, 200);
    const html = await bot.text();
    assert.match(html, /<meta property="og:image" content="https:\/\/play\.kasseal\.com\/play\/og\/race\/[A-Za-z0-9]{10}\.png">/);
    assert.match(html, /<meta name="twitter:card" content="summary_large_image">/);
    assert.match(html, /finished 2nd of 1 on Ice Canyon/);
    assert.ok(!html.includes(alice.address) && !html.includes('kaspatest:'), 'no address in the page');
    const person = await fetch(`${base}/r/${code}`, { headers: { 'user-agent': 'Mozilla/5.0 Chrome/130' }, redirect: 'manual' });
    assert.equal(person.status, 302);
    assert.equal(person.headers.get('location'), '/');
    const png = await fetch(`${base}/play/og/race/${code}.png`);
    assert.equal(png.status, 200);
    assert.equal(png.headers.get('content-type'), 'image/png');
    const bytes = Buffer.from(await png.arrayBuffer());
    assert.equal(bytes.subarray(0, 8).toString('hex'), PNG_MAGIC);
    assert.equal(bytes.readUInt32BE(16), 1200);
    assert.equal(bytes.readUInt32BE(20), 630);
    const drawn = id.share.drawn;
    assert.equal((await fetch(`${base}/play/og/race/${code}.png`)).status, 200);
    assert.equal(id.share.drawn, drawn, 'the second request is served from the cache');
    // query strings carry nothing: the card is the record's
    assert.equal((await fetch(`${base}/play/og/race/${code}.png?place=1&name=Hacker`)).status, 200);
    assert.equal(id.share.drawn, drawn);
    for (const bad of ['AAAAAAAAAA', 'short', '%3Cscript%3E', `${code}/x`]) {
      assert.equal((await fetch(`${base}/play/og/race/${bad}.png`)).status, 404, bad);
    }
    const unknown = await fetch(`${base}/r/AAAAAAAAAA`, { headers: { 'user-agent': BOT_UA } });
    assert.equal(unknown.status, 404);
    assert.ok(!(await unknown.text()).includes('og:image'));
    assert.equal((await fetch(`${base}/play/og/race/${code}.png`, { method: 'POST' })).status, 405);
  });
});

test('http: POST /play/share/fit needs a session from the game origin; /f/<code> and its PNG work', async () => {
  const id = identityAt(Date.now);
  buy(id, alice.address, 'crown-head', 100n * KAS);
  await withHttp(id, async (base) => {
    const post = (h: Record<string, string>, body: unknown) => fetch(`${base}/play/share/fit`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', ...h }, body: JSON.stringify(body) });
    assert.equal((await post({}, { outfit: { head: 'crown' } })).status, 401, 'signed-in players only');
    assert.equal((await post({ authorization: `Bearer ${token(id)}`, origin: 'https://evil.example' }, { outfit: {} })).status, 403);
    const r = await post({ authorization: `Bearer ${token(id)}` }, { outfit: { bodyColor: 'teal', head: 'crown' } });
    assert.equal(r.status, 200);
    const { code, url } = await r.json() as { code: string; url: string };
    assert.equal(url, `${ORIGIN}/f/${code}`);
    const page = await (await fetch(`${base}/f/${code}`, { headers: { 'user-agent': 'TelegramBot (like TwitterBot)' } })).text();
    assert.match(page, new RegExp(`/play/og/fit/${code}\\.png`));
    const png = await fetch(`${base}/play/og/fit/${code}.png`);
    assert.equal(png.status, 200);
    assert.equal(Buffer.from(await png.arrayBuffer()).subarray(0, 8).toString('hex'), PNG_MAGIC);
  });
});

// ---------------------------------------------------------------- the room server

test('rooms: after a networked race each human gets their own code, for a card of their own result', () => {
  const w = new World();
  const id = identityAt(() => Date.UTC(2026, 11, 5));
  w.manager.identity = id;
  const a = w.client('1.1.1.1');
  const b = w.client('2.2.2.2');
  create(a, 'Alpha');
  join(b, a.room!.code, 'Bravo');
  a.now({ t: 'auth', token: token(id) });
  a.now({ t: 'ready', ready: true });
  b.now({ t: 'ready', ready: true });
  a.send({ t: 'start' });
  w.run(200_000, 4, () => a.results !== null && b.results !== null);
  const sa = a.inbox.filter((m) => m.t === 'shareCode');
  const sb = b.inbox.filter((m) => m.t === 'shareCode');
  assert.equal(sa.length, 1);
  assert.equal(sb.length, 1);
  const ca = (sa[0] as { code: string }).code;
  const cb = (sb[0] as { code: string }).code;
  assert.notEqual(ca, cb, 'each racer gets only their own code');
  const mine = a.results!.rows.find((r) => r.id === a.me!.id)!;
  const ra = id.share.raceInput(ca)!;
  assert.deepEqual([ra.place, ra.field, ra.timeMs], [mine.place, a.results!.rows.length, mine.dnf ? null : mine.timeMs]);
  const rb = id.share.raceInput(cb)!;
  assert.equal(rb.name, 'Bravo');
  assert.equal(rb.place, b.results!.rows.find((r) => r.id === b.me!.id)!.place);
  id.close();
});
