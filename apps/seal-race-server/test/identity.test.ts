/**
 * Kaspa identity: the signed sign-in, sessions on the socket, leaderboards and badges recorded from the
 * server's own race results, the shop's L1 payment check, and the tip status route. Everything runs on mocks: no
 * network, no keys of value.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { BADGES, badgesOf, CONFIRM_DEPTH, EMPTY_STATS, netConfig, sanitizeLoadout, SOMPI_PER_KAS } from '@kasseal/seal-race-net';
import type { RaceResults, ResultRow } from '@kasseal/seal-race-net';
import { createRace } from '@kasseal/seal-race-sim';
import type { IdentityConfig } from '../src/identity/config.ts';
import { loadIdentityConfig } from '../src/identity/config.ts';
import { judgePayment } from '../src/identity/l1.ts';
import type { L1Tx, TxSource } from '../src/identity/l1.ts';
import { NameLookup } from '../src/identity/names.ts';
import { Identity } from '../src/identity/service.ts';
import { CHALLENGE_TTL_MS, IdentityError, PlaySessions, SESSION_TTL_MS, playMessage } from '../src/identity/session.ts';
import { World, create, join, queue, testConfig } from './harness.ts';
import { loadPubConfig } from '../src/config.ts';
import { MIN_INPUTS, ipNetwork, rankedSeats } from '../src/identity/ranked.ts';
import { PROTOCOL_VERSION, simFingerprint } from '@kasseal/seal-race-net';
import { signKaspaMessage, testKey } from './identity-keys.ts';

const ORIGIN = 'https://play.kasseal.com';
const SECRET = Buffer.alloc(32, 3);
const alice = testKey(1);
const bob = testKey(2);
const SHOP = testKey(99).address;

function sessions(clock: () => number, secret = SECRET): PlaySessions {
  return new PlaySessions({ network: 'testnet-10', secret, allowedOrigins: [ORIGIN], clock });
}

function signIn(s: PlaySessions, k = alice, origin = ORIGIN): string {
  const c = s.challenge({ address: k.address }, origin);
  return s.open({ address: k.address, nonce: c.nonce, expiresMs: c.expiresMs, signature: signKaspaMessage(k, c.message) }, origin).token;
}

function refused(fn: () => unknown, code: string): void {
  assert.throws(fn, (e: unknown) => e instanceof IdentityError && e.code === code, `expected ${code}`);
}

// ---------------------------------------------------------------- signature verification

test('sign-in: a valid signature over the play challenge opens a session for that address', () => {
  let now = 1_800_000_000_000;
  const s = sessions(() => now);
  const c = s.challenge({ address: alice.address }, ORIGIN);
  assert.equal(c.message, playMessage('play.kasseal.com', 'testnet-10', alice.address, c.nonce, c.expiresMs));
  assert.match(c.message, /^kasseal-play\/1 play\.kasseal\.com testnet-10 kaspatest:/);
  const open = s.open({ address: alice.address, nonce: c.nonce, expiresMs: c.expiresMs, signature: signKaspaMessage(alice, c.message) }, ORIGIN);
  assert.equal(open.address, alice.address);
  assert.equal(open.expiresMs, c.expiresMs + SESSION_TTL_MS);
  assert.equal(s.holder(open.token), alice.address);
  assert.equal(s.require(`Bearer ${open.token}`), alice.address);
  now = open.expiresMs + 1;
  assert.equal(s.holder(open.token), null, 'the session ends after 7 days');
});

test('sign-in: wrong domain (another origin, or a message naming another site) is refused', () => {
  const s = new PlaySessions({ network: 'testnet-10', secret: SECRET, allowedOrigins: [ORIGIN, 'https://other.example'], clock: () => 1e12 });
  const c = s.challenge({ address: alice.address }, ORIGIN);
  const sig = signKaspaMessage(alice, c.message);
  // the same signed challenge presented by another allowed site: its nonce tag names play.kasseal.com
  refused(() => s.open({ address: alice.address, nonce: c.nonce, expiresMs: c.expiresMs, signature: sig }, 'https://other.example'), 'session-invalid');
  // a signature over a message that names another domain (with this site's nonce) does not verify
  const forged = signKaspaMessage(alice, c.message.replace('play.kasseal.com', 'evil.example'));
  refused(() => s.open({ address: alice.address, nonce: c.nonce, expiresMs: c.expiresMs, signature: forged }, ORIGIN), 'session-signature');
  // origins that are not allowed cannot even ask
  refused(() => s.challenge({ address: alice.address }, 'https://evil.example'), 'origin');
  refused(() => s.challenge({ address: alice.address }, undefined), 'origin-required');
});

test('sign-in: an expired challenge is refused', () => {
  let now = 1e12;
  const s = sessions(() => now);
  const c = s.challenge({ address: alice.address }, ORIGIN);
  now += CHALLENGE_TTL_MS + 1;
  refused(() => s.open({ address: alice.address, nonce: c.nonce, expiresMs: c.expiresMs, signature: signKaspaMessage(alice, c.message) }, ORIGIN), 'session-expired');
});

test('sign-in: a replayed nonce is refused; a tampered expiry or another key never verifies', () => {
  const s = sessions(() => 1e12);
  const c = s.challenge({ address: alice.address }, ORIGIN);
  const body = { address: alice.address, nonce: c.nonce, expiresMs: c.expiresMs, signature: signKaspaMessage(alice, c.message) };
  s.open(body, ORIGIN);
  refused(() => s.open(body, ORIGIN), 'session-replay');
  const c2 = s.challenge({ address: alice.address }, ORIGIN);
  refused(() => s.open({ address: alice.address, nonce: c2.nonce, expiresMs: c2.expiresMs + 1, signature: signKaspaMessage(alice, c2.message) }, ORIGIN), 'session-invalid');
  refused(() => s.open({ address: alice.address, nonce: c2.nonce, expiresMs: c2.expiresMs, signature: signKaspaMessage(bob, c2.message) }, ORIGIN), 'session-signature');
  // a nonce issued for alice cannot sign bob in
  refused(() => s.open({ address: bob.address, nonce: c2.nonce, expiresMs: c2.expiresMs, signature: signKaspaMessage(bob, c2.message) }, ORIGIN), 'session-invalid');
});

test('sign-in: only P2PK addresses of this network', () => {
  const s = sessions(() => 1e12);
  refused(() => s.challenge({ address: testKey(1, 'kaspa').address }, ORIGIN), 'bad-request');
  refused(() => s.challenge({ address: 'kaspatest:nonsense' }, ORIGIN), 'bad-request');
  const p2sh = 'kaspatest:' + alice.address.slice(10); // same body, version byte differs -> checksum fails
  refused(() => s.challenge({ address: p2sh.replace(/.$/, 'x') }, ORIGIN), 'bad-request');
});

test('sign-in: a signature made by the Kaspa SDK\'s signMessage (what Kastle calls: kaspa-wasm `signMessage({ message, privateKey })`, aux randomness on) opens a session, on testnet 10 and mainnet', async () => {
  const { loadKaspaSdk } = await import('@kassealhq/sdk/node');
  const sdk = loadKaspaSdk() as unknown as {
    PrivateKey: new (hex: string) => { toKeypair(): { toAddress(n: string): { toString(): string } } };
    signMessage(v: { message: string; privateKey: unknown }): string;
  };
  for (const network of ['testnet-10', 'mainnet'] as const) {
    const sk = new sdk.PrivateKey('b7e151628aed2a6abf7158809cf4f3c762e7160f38b4da56a784d9045190cfef'); // a throwaway key (a BIP-340 test vector)
    const address = sk.toKeypair().toAddress(network).toString();
    const s = new PlaySessions({ network, secret: SECRET, allowedOrigins: [ORIGIN], clock: () => 1_800_000_000_000 });
    const c = s.challenge({ address }, ORIGIN);
    const signature = sdk.signMessage({ message: c.message, privateKey: sk });
    assert.match(signature, /^[0-9a-f]{128}$/, 'a 64-byte Schnorr signature in hex');
    assert.equal(s.open({ address, nonce: c.nonce, expiresMs: c.expiresMs, signature }, ORIGIN).address, address);
    // another signature of the same challenge (other aux randomness) still verifies, but the nonce is spent
    refused(() => s.open({ address, nonce: c.nonce, expiresMs: c.expiresMs, signature: sdk.signMessage({ message: c.message, privateKey: sk }) }, ORIGIN), 'session-replay');
  }
});

// ---------------------------------------------------------------- session handling

test('session tokens: tampered, foreign-secret, or other-address tokens are not sessions', () => {
  const s = sessions(() => 1e12);
  const t = signIn(s);
  assert.equal(s.holder(t), alice.address);
  assert.equal(s.holder(t.replace(/~.*/, `~${bob.address}`)), null, 'the address is bound by the tag');
  assert.equal(s.holder(t.replace(/\.(\d)/, '.9')), null, 'the expiry is bound by the tag');
  assert.equal(sessions(() => 1e12, Buffer.alloc(32, 4)).holder(t), null, 'another server secret');
  assert.equal(s.holder('ks1.' + t.slice(4)), null, 'an app session token is never a play session');
  assert.equal(s.holder(''), null);
  refused(() => s.require(undefined), 'session-required');
});

function testCfg(over: Partial<IdentityConfig> = {}): IdentityConfig {
  return {
    ...loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'testnet-10' }), secret: SECRET, dataDir: '', kassealApi: '',
    shopAddress: SHOP, ...over,
  };
}

class FakeChain implements TxSource {
  blue = 1_000_000;
  txs = new Map<string, L1Tx>();
  async tx(txid: string): Promise<L1Tx | null> { return this.txs.get(txid) ?? null; }
  async virtualBlueScore(): Promise<number> { return this.blue; }
}

function identityFor(clock: () => number, chain = new FakeChain(), over: Partial<IdentityConfig> = {}): Identity {
  return new Identity(testCfg(over), [ORIGIN], { clock, txSource: chain, names: new NameLookup('', fetch, clock) });
}

test('socket auth: a signed-in player keeps the typed name until a Kaspa name is found (then shows it), the address and badges; sign-out restores the typed name', () => {
  const w = new World();
  const id = identityFor(() => 1e12);
  w.manager.identity = id;
  id.onName = (a, v) => w.manager.identityName(a, v.name);
  const a = w.client('1.1.1.1');
  const b = w.client('2.2.2.2');
  create(a, 'Alpha');
  join(b, a.room!.code, 'Bravo');
  const token = signIn(id.sessions);
  a.now({ t: 'auth', token });
  const authed = a.inbox.find((m) => m.t === 'authed');
  assert.ok(authed && authed.t === 'authed' && authed.address === alice.address);
  const row = b.room!.players.find((p) => p.id === a.me!.id)!;
  assert.equal(row.addr, alice.address);
  assert.deepEqual(row.badges, []);
  assert.equal(row.name, 'Alpha', 'no .kas or profile name yet: the typed name, not the short address');
  // a later lookup result redraws the tag everywhere
  w.manager.identityName(alice.address, 'mochi.kas');
  w.settle();
  assert.equal(b.room!.players.find((p) => p.id === a.me!.id)!.name, 'mochi.kas');
  // a signed-in player cannot rename over the Kaspa name
  a.now({ t: 'name', name: 'Imposter' });
  assert.equal(b.room!.players.find((p) => p.id === a.me!.id)!.name, 'mochi.kas');
  // sign out
  a.now({ t: 'auth', token: '' });
  const back = b.room!.players.find((p) => p.id === a.me!.id)!;
  assert.equal(back.name, 'Alpha');
  assert.equal(back.addr, undefined);
  // a bad token is "not signed in", never an error
  a.now({ t: 'auth', token: 'kp1.1.2.3~x' });
  const last = a.inbox.filter((m) => m.t === 'authed').at(-1)!;
  assert.ok(last.t === 'authed' && last.address === null);
  assert.equal(b.room!.players.find((p) => p.id === a.me!.id)!.addr, undefined);
});

// ---------------------------------------------------------------- leaderboard from server results

function row(over: Partial<ResultRow>): ResultRow {
  return { place: 1, seat: 0, name: 'x', id: null, isBot: false, finishTick: 5000, timeMs: 84_000, fish: 3, coins: 10, loadout: null, dnf: false, auto: false, splitsMs: [], ...over };
}

test('leaderboard: recorded from the race server results only (wins need 2 competing humans; AFK rows never count)', () => {
  const now = Date.UTC(2026, 11, 5);
  const id = identityFor(() => now);
  const state = createRace(netConfig({ track: 'glacier-run', seed: 1, seats: 10, bots: [3, 4, 5, 6, 7, 8, 9] }));
  const results: RaceResults = {
    raceNo: 1, track: 'glacier-run', finishHash: 'h', endTick: 6000,
    rows: [row({ seat: 0, place: 1, timeMs: 84_000 }), row({ seat: 1, place: 2, timeMs: 85_000, coins: 4 }), row({ seat: 2, place: 3, auto: true }), row({ seat: 3, place: 4, isBot: true })],
  };
  const humans = [
    { seat: 0, id: 'a', address: alice.address, ip: '1.1.1.1', inputs: 50 },
    { seat: 1, id: 'b', address: bob.address, ip: '2.2.2.2', inputs: 50 },
    { seat: 2, id: 'c', address: testKey(3).address, ip: '3.3.3.3', inputs: 50 },
  ];
  id.raceEnded(results, humans, state, true);
  assert.equal(results.rows[0]!.addr, alice.address, 'the row carries the address for Tip');
  const a = id.store.month('2026-12', alice.address);
  assert.deepEqual([a.races, a.wins, a.podiums, a.coins, a.bestGlacierMs], [1, 1, 1, 10, 84_000]);
  const b = id.store.month('2026-12', bob.address);
  assert.deepEqual([b.races, b.wins, b.podiums, b.coins], [1, 0, 1, 4]);
  assert.equal(id.store.month('2026-12', testKey(3).address).races, 0, 'an autopiloted row is not recorded');
  assert.deepEqual(id.badges(alice.address), ['first-race', 'first-win']);
  // a solo race against bots counts the race and the time, not the win
  id.raceEnded({ ...results, rows: [row({ seat: 0, place: 1, timeMs: 83_000 })] }, [{ seat: 0, id: 'a', address: bob.address, ip: '2.2.2.2', inputs: 50 }], state, true);
  const b2 = id.store.month('2026-12', bob.address);
  assert.deepEqual([b2.races, b2.wins, b2.bestGlacierMs], [2, 0, 83_000]);
  const lb = id.leaderboard('2026-12', 'glacier-run');
  assert.deepEqual(lb.rows.map((r) => [r.rank, r.address, r.value]), [[1, bob.address, 83_000], [2, alice.address, 84_000]]);
  assert.equal(id.leaderboard('2026-12', 'wins').rows[0]!.address, alice.address);
  assert.deepEqual(lb.seasons, ['2026-12']);
});

test('leaderboard: a full networked race records the signed-in racer; no client message can add a result', () => {
  const w = new World();
  const id = identityFor(() => Date.UTC(2026, 11, 5));
  w.manager.identity = id;
  const a = w.client('1.1.1.1');
  const b = w.client('2.2.2.2');
  create(a, 'Alpha');
  join(b, a.room!.code, 'Bravo');
  a.now({ t: 'auth', token: signIn(id.sessions) });
  // a forged end-of-race report changes nothing (reports are telemetry, never results)
  a.now({ t: 'report', race: 1, fpsAvg: 60, fpsLow1: 50, rttP50: 1, rttP99: 2, rollbacks: 0, mismatches: 0, corrections: 0, quality: 'high', dpr10: 10 });
  assert.equal(id.store.allTime(alice.address).races, 0);
  a.now({ t: 'ready', ready: true });
  b.now({ t: 'ready', ready: true });
  a.send({ t: 'start' });
  w.run(200_000, 4, () => a.results !== null && b.results !== null);
  const mine = a.results!.rows.find((r) => r.id === a.me!.id)!;
  assert.equal(mine.addr, alice.address);
  assert.equal(b.results!.rows.find((r) => r.id === b.me!.id)!.addr, undefined, 'guests carry no address');
  const st = id.store.allTime(alice.address);
  assert.equal(st.races, mine.dnf ? 0 : 1);
  assert.equal(st.coins, mine.coins ?? 0);
  assert.equal(st.wins, 0, 'a private room never counts wins (and Bravo is a guest)');
  assert.equal(st.podiums, 0);
});

// ---------------------------------------------------------------- ranked races

function signedIn(id: Identity, k: ReturnType<typeof testKey>): string {
  const c = id.sessions.challenge({ address: k.address }, ORIGIN);
  return id.sessions.open({ address: k.address, nonce: c.nonce, expiresMs: c.expiresMs, signature: signKaspaMessage(k, c.message) }, ORIGIN).token;
}

test('ranked: one person with a second idle tab in a private room (one IP, 0 bots) farms no wins', () => {
  const id = identityFor(() => Date.UTC(2026, 11, 5));
  const w = new World();
  w.manager.identity = id;
  const a = w.client('9.9.9.9');
  const b = w.client('9.9.9.9');
  b.autopilot = false; // the second tab never presses a key
  create(a, 'Main');
  join(b, a.room!.code, 'Alt');
  a.now({ t: 'auth', token: signedIn(id, alice) });
  a.now({ t: 'settings', bots: 0 });
  let finished = 0;
  for (let race = 1; race <= 3; race++) {
    a.results = null;
    a.now({ t: 'ready', ready: true });
    b.now({ t: 'ready', ready: true });
    a.send({ t: 'start' });
    w.run(400_000, 4, () => a.results !== null && a.results.raceNo === race);
    const mine = a.results!.rows.find((r) => r.id === a.me!.id)!;
    assert.equal(a.results!.rows.length, 2, 'two seats, no bots');
    if (!mine.dnf) finished++;
  }
  const st = id.store.month('2026-12', alice.address);
  assert.equal(st.races, finished, 'the races still count');
  assert.ok(st.bestGlacierMs !== null || st.bestCanyonMs !== null || finished === 0, 'and the best time');
  assert.deepEqual([st.wins, st.podiums], [0, 0], 'no wins or podiums');
  assert.equal(id.leaderboard('2026-12', 'wins').rows.length, 0, 'nobody on the Wins board');
  assert.ok(!id.badges(alice.address).includes('first-win'));
});

/** Two Quick Race players in one public room (real sim, no fill bots so both make the podium), both signed in. */
function publicRace(ipA: string, ipB: string, idleB = false) {
  const id = identityFor(() => Date.UTC(2026, 11, 5));
  const w = new World(testConfig({ pub: { ...loadPubConfig({}), fillBots: false } }));
  w.manager.identity = id;
  const a = w.client(ipA);
  const b = w.client(ipB);
  b.autopilot = !idleB;
  queue(a, 'Alpha');
  queue(b, 'Bravo');
  assert.equal(a.room!.code, b.room!.code, 'same public room');
  a.now({ t: 'auth', token: signedIn(id, alice) });
  b.now({ t: 'auth', token: signedIn(id, bob) });
  w.run(600_000, 4, () => a.results !== null && b.results !== null);
  assert.ok(a.results, 'the race ended');
  const ra = a.results!.rows.find((r) => r.id === a.me!.id)!;
  const rb = a.results!.rows.find((r) => r.id === b.me!.id)!;
  return { id, ra, rb, sa: id.store.month('2026-12', alice.address), sb: id.store.month('2026-12', bob.address) };
}

test('ranked: a normal 2-player public race (signed in, both racing, 2 IPs) counts wins and podiums', () => {
  const { ra, rb, sa, sb } = publicRace('1.1.1.1', '2001:db8:1::5');
  assert.equal(ra.dnf || rb.dnf, false, 'both finished');
  assert.deepEqual([ra.auto, rb.auto], [false, false]);
  assert.deepEqual([sa.races, sb.races], [1, 1]);
  assert.deepEqual([sa.wins, sb.wins], [ra.place === 1 ? 1 : 0, rb.place === 1 ? 1 : 0]);
  assert.equal(sa.wins + sb.wins, 1, 'the winner has the win');
  assert.deepEqual([sa.podiums, sb.podiums], [1, 1], 'two racers: both on the podium');
});

test('ranked: a public race does not count when both players share a network, or one of them only idles', () => {
  // two accounts, one network (the IPv6 /64 is one line): races count, wins and podiums do not
  const same = publicRace('2001:db8:7:9::1', '2001:db8:7:9:ffff::2');
  assert.deepEqual([same.sa.wins, same.sa.podiums, same.sb.wins, same.sb.podiums], [0, 0, 0, 0]);
  assert.deepEqual([same.sa.races, same.sb.races], [1, 1]);
  // a signed-in second account that never presses a key (auto-driven): not a competitor, so no ranked race
  const idle = publicRace('1.1.1.1', '2.2.2.2', true);
  assert.equal(idle.rb.auto, true);
  assert.deepEqual([idle.sa.wins, idle.sa.podiums], [0, 0]);
  assert.equal(idle.sb.races, 0, 'the idle row is not recorded at all');
});

test('ranked (pure): networks are IPv4 addresses or IPv6 /64s; the rule needs a public room and 2 competitors', () => {
  assert.equal(ipNetwork('1.2.3.4'), '1.2.3.4');
  assert.equal(ipNetwork('::ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(ipNetwork('2001:db8:7:9::1'), '2001:db8:7:9::/64');
  assert.equal(ipNetwork('2001:0DB8:0007:0009:aaaa:bbbb:cccc:dddd'), '2001:db8:7:9::/64');
  assert.equal(ipNetwork('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(ipNetwork('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.notEqual(ipNetwork('2001:db8:7:9::1'), ipNetwork('2001:db8:7:a::1'));
  const state = createRace(netConfig({ track: 'glacier-run', seed: 1, seats: 4, bots: [2, 3] }));
  const h = (seat: number, ip: string | null, inputs = 50, address: string | null = testKey(seat + 10).address) => ({ seat, address, ip, inputs });
  assert.deepEqual([...rankedSeats(true, [h(0, '1.1.1.1'), h(1, '2.2.2.2')], state, 2)], [0, 1]);
  assert.equal(rankedSeats(false, [h(0, '1.1.1.1'), h(1, '2.2.2.2')], state, 2).size, 0, 'private room');
  assert.equal(rankedSeats(true, [h(0, '1.1.1.1'), h(1, '1.1.1.1')], state, 2).size, 0, 'one IP');
  assert.equal(rankedSeats(true, [h(0, '1.1.1.1'), h(1, '2.2.2.2', MIN_INPUTS - 1)], state, 2).size, 0, 'an idle second seat');
  assert.equal(rankedSeats(true, [h(0, '1.1.1.1'), h(1, '2.2.2.2', 50, null)], state, 2).size, 0, 'a guest');
  assert.equal(rankedSeats(true, [h(0, '1.1.1.1'), h(1, null)], state, 2).size, 0, 'a player who left');
  // three humans, one idle: the race is ranked, only the two who raced are credited
  assert.deepEqual([...rankedSeats(true, [h(0, '1.1.1.1'), h(1, '2.2.2.2'), h(2, '3.3.3.3', 0)], state, 2)], [0, 1]);
});

test('badges are data computed from the stats', () => {
  assert.deepEqual(badgesOf(EMPTY_STATS), []);
  const all = badgesOf({ races: 100, wins: 1, podiums: 10, coins: 100, airCoins: 10, storms: 1, bestGlacierMs: 1, bestCanyonMs: null });
  assert.deepEqual(all, BADGES.map((b) => b.id));
});

test('sponsored-race hook: eligible until marked, once per address', () => {
  const id = identityFor(() => 1e12);
  assert.equal(id.me(alice.address).eligibleForSponsoredRace, true);
  assert.equal(id.store.markSponsored(alice.address, 1e12), true);
  assert.equal(id.store.markSponsored(alice.address, 1e12), false);
  assert.equal(id.me(alice.address).eligibleForSponsoredRace, false);
});

// ---------------------------------------------------------------- shop: payment verification

const KAS = BigInt(SOMPI_PER_KAS);
const PRICE = 200n * KAS; // the Kaspa Beanie's testnet price (price list)
const txid = (n: number): string => n.toString(16).padStart(64, '0');

function payment(over: Partial<L1Tx> = {}, at = 1e12): L1Tx {
  return {
    txid: txid(1), accepted: true, acceptingBlueScore: 1_000_000 - CONFIRM_DEPTH, acceptingTimeMs: at - 60_000,
    inputs: [{ address: alice.address, amount: 5n * PRICE }],
    outputs: [{ address: SHOP, amount: PRICE }, { address: alice.address, amount: 4n * PRICE - 10_000n }],
    ...over,
  };
}

test('shop: judgePayment checks sender, receiver, amount, depth and age', () => {
  const rule = { sender: alice.address, receiver: SHOP, priceSompi: PRICE, now: 1e12, maxAgeMs: 86_400_000 };
  const deep = { found: true, accepted: true, confirmations: CONFIRM_DEPTH };
  assert.deepEqual(judgePayment(payment(), deep, rule), { ok: true, paidSompi: PRICE });
  assert.equal((judgePayment(null, { found: false, accepted: false, confirmations: 0 }, rule) as { reason: string }).reason, 'not-found');
  assert.equal((judgePayment(payment(), { found: true, accepted: true, confirmations: 3 }, rule) as { reason: string }).reason, 'unconfirmed');
  assert.equal((judgePayment(payment({ accepted: false }), { found: true, accepted: false, confirmations: 0 }, rule) as { reason: string }).reason, 'unconfirmed');
  assert.equal((judgePayment(payment({ outputs: [{ address: SHOP, amount: PRICE - 1n }] }), deep, rule) as { reason: string }).reason, 'wrong-amount');
  assert.equal((judgePayment(payment({ outputs: [{ address: bob.address, amount: PRICE }] }), deep, rule) as { reason: string }).reason, 'wrong-receiver');
  assert.equal((judgePayment(payment({ inputs: [{ address: bob.address, amount: 5n * PRICE }] }), deep, rule) as { reason: string }).reason, 'wrong-sender');
  assert.equal((judgePayment(payment({ inputs: [{ address: alice.address, amount: PRICE }, { address: bob.address, amount: PRICE }] }), deep, rule) as { reason: string }).reason, 'wrong-sender', 'every input must be the signed-in address');
  assert.equal((judgePayment(payment({ acceptingTimeMs: 1e12 - 2 * 86_400_000 }), deep, rule) as { reason: string }).reason, 'too-old');
});

test('shop: claim flow: unconfirmed -> pending, then owned; a reused txid is refused; wrong amount/receiver refused', async () => {
  const now = 1e12;
  const chain = new FakeChain();
  const id = identityFor(() => now, chain);
  const claim = (who: string, t: string) => id.claim(who, { itemId: 'beanie-head', txid: t });
  // not on chain yet
  assert.deepEqual(await claim(alice.address, txid(1)), { status: 'pending', reason: 'not-found', confirmations: 0 });
  // seen, 3 deep
  chain.txs.set(txid(1), payment({ acceptingBlueScore: chain.blue - 3 }));
  assert.deepEqual(await claim(alice.address, txid(1)), { status: 'pending', reason: 'unconfirmed', confirmations: 3 });
  // deep enough
  chain.blue += CONFIRM_DEPTH;
  assert.deepEqual(await claim(alice.address, txid(1)), { status: 'owned', itemId: 'beanie-head', txid: txid(1) });
  assert.deepEqual(id.store.owned(alice.address), ['beanie-head']);
  // the same claim again is idempotent; the same txid for someone else is a replay
  assert.equal((await claim(alice.address, txid(1))).status, 'owned');
  await assert.rejects(claim(bob.address, txid(1)), (e: unknown) => e instanceof IdentityError && e.code === 'txid-used');
  // bob: wrong amount, wrong receiver
  chain.txs.set(txid(2), payment({ inputs: [{ address: bob.address, amount: PRICE }], outputs: [{ address: SHOP, amount: PRICE / 2n }] }));
  await assert.rejects(claim(bob.address, txid(2)), (e: unknown) => e instanceof IdentityError && e.code === 'wrong-amount');
  chain.txs.set(txid(3), payment({ inputs: [{ address: bob.address, amount: PRICE }], outputs: [{ address: bob.address, amount: PRICE }] }));
  await assert.rejects(claim(bob.address, txid(3)), (e: unknown) => e instanceof IdentityError && e.code === 'wrong-receiver');
  // alice's payment cannot buy bob the item
  chain.txs.set(txid(4), payment());
  await assert.rejects(claim(bob.address, txid(4)), (e: unknown) => e instanceof IdentityError && e.code === 'wrong-sender');
  assert.deepEqual(id.store.owned(bob.address), []);
  // unknown item
  await assert.rejects(id.claim(alice.address, { itemId: 'nope', txid: txid(5) }), (e: unknown) => e instanceof IdentityError && e.code === 'no-item');
});

test('shop: the Gold Seal is earned with a first win against other players (never sold)', () => {
  const id = identityFor(() => 1e12);
  const line = (place: number, ranked: boolean) => ({ season: '2026-12', address: alice.address, track: 'glacier-run', finished: true, timeMs: 80_000, place, ranked, coins: 0, airCoins: 0, storm: false });
  id.store.record(line(1, false) as never); // a win against bots only: not a ranked win
  assert.equal(sanitizeLoadout({ bodyColor: 'gilded' }, id.unlocked(alice.address))!.bodyColor, 'teal');
  id.store.record(line(1, true) as never); // first ranked win: the First win badge
  assert.equal(sanitizeLoadout({ bodyColor: 'gilded' }, id.unlocked(alice.address))!.bodyColor, 'gilded');
  assert.ok(id.me(alice.address).owned.includes('test-gold-body'), 'the Shop shows it owned');
});

test('shop: an owned item unlocks its loadout value; without it the value falls back to the default', () => {
  const id = identityFor(() => 1e12);
  assert.equal(sanitizeLoadout({ bodyColor: 'gilded' }, id.unlocked(alice.address))!.bodyColor, 'teal');
  id.store.addPurchase({ txid: txid(9), address: alice.address, itemId: 'test-gold-body', sompi: PRICE, at: 1 });
  assert.equal(sanitizeLoadout({ bodyColor: 'gilded' }, id.unlocked(alice.address))!.bodyColor, 'gilded');
  assert.equal(sanitizeLoadout({ bodyColor: 'nope' }), null, 'unknown values still refuse the loadout');
  // over the socket
  const w = new World();
  w.manager.identity = id;
  const a = w.client('1.1.1.1');
  create(a, 'Alpha');
  a.now({ t: 'loadout', loadout: { bodyColor: 'gilded' } });
  assert.equal(a.room!.players[0]!.loadout.bodyColor, 'teal', 'a guest cannot equip it');
  a.now({ t: 'auth', token: signIn(id.sessions) });
  a.now({ t: 'loadout', loadout: { bodyColor: 'gilded' } });
  assert.equal(a.room!.players[0]!.loadout.bodyColor, 'gilded', 'the owner can');
});

// ---------------------------------------------------------------- HTTP routes

async function withHttp(id: Identity, fn: (base: string) => Promise<void>): Promise<void> {
  const srv = createServer((req, res) => { void id.http(req, res, '127.0.0.1').then((ok) => { if (!ok) { res.writeHead(404); res.end(); } }); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  try {
    await fn(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
}

test('http: sign-in round trip, /me with and without a session, tip status, no route to post a result', async () => {
  const chain = new FakeChain();
  chain.txs.set(txid(7), payment({ acceptingBlueScore: chain.blue - 12 }));
  const id = identityFor(Date.now, chain);
  await withHttp(id, async (base) => {
    const post = (p: string, body: unknown, h: Record<string, string> = {}) => fetch(base + p, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', ...h }, body: JSON.stringify(body) });
    const c = await (await post('/play/challenge', { address: alice.address })).json() as { message: string; nonce: string; expiresMs: number };
    const s = await (await post('/play/session', { address: alice.address, nonce: c.nonce, expiresMs: c.expiresMs, signature: signKaspaMessage(alice, c.message) })).json() as { token: string };
    const me = await fetch(base + '/play/me', { headers: { authorization: `Bearer ${s.token}` } });
    assert.equal(me.status, 200);
    const body = await me.json() as { address: string; eligibleForSponsoredRace: boolean; owned: string[] };
    assert.equal(body.address, alice.address);
    assert.equal(body.eligibleForSponsoredRace, true);
    assert.equal((await fetch(base + '/play/me')).status, 401);
    const cfg = await (await fetch(base + '/play/config')).json() as { enabled: boolean; network: string; shopAddress: string };
    assert.deepEqual([cfg.enabled, cfg.network, cfg.shopAddress], [true, 'testnet-10', SHOP]);
    const st = await (await fetch(`${base}/play/tx/${txid(7)}`)).json() as { found: boolean; accepted: boolean; confirmations: number };
    assert.deepEqual([st.found, st.accepted, st.confirmations], [true, true, 12]);
    assert.equal((await post('/play/result', { place: 1 }, { authorization: `Bearer ${s.token}` })).status, 404);
    // a claim from another origin is refused even with a session
    assert.equal((await post('/play/shop/claim', { itemId: 'test-gold-body', txid: txid(7) }, { authorization: `Bearer ${s.token}`, origin: 'https://evil.example' })).status, 403);
  });
});

test('config: off unless a network is set; the shop address must be on that network', () => {
  assert.equal(loadIdentityConfig({}).enabled, false);
  assert.throws(() => loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'testnet-10', SEAL_RACE_SHOP_ADDRESS: testKey(1, 'kaspa').address }), /not a testnet-10 address/);
  assert.throws(() => loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'testnet-11' }), /mainnet/);
  assert.equal(loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'mainnet' }).profileBase, 'https://app.kasseal.com');
});

test('free try-on (SEAL_RACE_TRY_ON=1): every shop item can be worn, signed in or not; off by default', () => {
  assert.equal(loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'mainnet' }).tryOn, false);
  const cfg = loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'mainnet', SEAL_RACE_TRY_ON: '1' });
  assert.equal(cfg.tryOn, true);
  const id = new Identity({ ...cfg, dataDir: '', kassealApi: '' }, []);
  assert.equal(id.config().tryOn, true);
  const l = sanitizeLoadout({ bodyColor: 'galaxy', head: 'beanie', neck: 'kaspa-chain' }, id.unlocked(null))!;
  assert.deepEqual([l.bodyColor, l.head, l.neck], ['galaxy', 'beanie', 'kaspa-chain']);
});

test('free try-on: shop items in the loadout sent with create / join / queue survive entering the room', () => {
  const cfg = loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'mainnet', SEAL_RACE_TRY_ON: '1' });
  const w = new World();
  w.manager.identity = new Identity({ ...cfg, dataDir: '', kassealApi: '' }, []);
  const a = w.client('1.1.1.1');
  a.now({ t: 'create', v: PROTOCOL_VERSION, fp: simFingerprint(), name: 'Alpha', loadout: { head: 'crown', neck: 'scarf' } });
  const room = [...w.manager.rooms.values()][0]!;
  assert.deepEqual([room.players[0]!.loadout.head, room.players[0]!.loadout.neck], ['crown', 'scarf']);
});

test('shop: The Sutton Package is sold only as a set (1,000 KAS), unlocks both, and is refused once owned', async () => {
  const now = 1e12;
  const chain = new FakeChain();
  const id = identityFor(() => now, chain);
  const kas = (k: number) => BigInt(k) * KAS;
  const pay = (n: number, amount: bigint) => chain.txs.set(txid(n), payment({ inputs: [{ address: alice.address, amount }], outputs: [{ address: SHOP, amount }], acceptingBlueScore: chain.blue - CONFIRM_DEPTH }));
  // set only: the glasses are not sold on their own
  pay(20, kas(500));
  await assert.rejects(id.claim(alice.address, { itemId: 'glasses-face', txid: txid(20) }), (e: unknown) => e instanceof IdentityError && e.code === 'no-item');
  // the set: 1,000 KAS
  pay(21, kas(1000));
  assert.equal((await id.claim(alice.address, { itemId: 'sutton-package', txid: txid(21) })).status, 'owned');
  const l = sanitizeLoadout({ head: 'fedora', face: 'glasses' }, id.unlocked(alice.address))!;
  assert.deepEqual([l.head, l.face], ['fedora', 'glasses']);
  // owning both: the bundle (and each part) is refused
  pay(22, kas(1000));
  await assert.rejects(id.claim(alice.address, { itemId: 'sutton-package', txid: txid(22) }), (e: unknown) => e instanceof IdentityError && e.code === 'already-owned');
  await assert.rejects(id.claim(alice.address, { itemId: 'fedora-head', txid: txid(22) }), (e: unknown) => e instanceof IdentityError && e.code === 'no-item', 'a set-only part is never sold alone');
});

test('http: GET /play/stats/kaspa: confirmed plain Shop purchases count once each; unconfirmed and refused payments never', async () => {
  const chain = new FakeChain();
  const now = { t: 1e12 };
  const id = identityFor(() => now.t, chain);
  const claim = (who: string, item: string, t: string) => id.claim(who, { itemId: item, txid: t });
  // a confirmed purchase paying a little over the price: what reached the shop address counts
  chain.txs.set(txid(31), payment({ txid: txid(31), outputs: [{ address: SHOP, amount: PRICE + 5n }, { address: alice.address, amount: PRICE }] }));
  assert.equal((await claim(alice.address, 'beanie-head', txid(31))).status, 'owned');
  // seen but not deep enough: pending, not counted
  const CROWN = 600n * KAS; // the crown's testnet price
  chain.txs.set(txid(32), payment({ txid: txid(32), acceptingBlueScore: chain.blue - 3, outputs: [{ address: SHOP, amount: CROWN }] }));
  assert.equal((await claim(alice.address, 'crown-head', txid(32))).status, 'pending');
  // refused: paid someone else, and too little
  chain.txs.set(txid(33), payment({ txid: txid(33), inputs: [{ address: bob.address, amount: 5n * PRICE }], outputs: [{ address: bob.address, amount: PRICE }] }));
  await assert.rejects(claim(bob.address, 'beanie-head', txid(33)), (e: unknown) => e instanceof IdentityError && e.code === 'wrong-receiver');
  chain.txs.set(txid(34), payment({ txid: txid(34), inputs: [{ address: bob.address, amount: 5n * PRICE }], outputs: [{ address: SHOP, amount: PRICE / 2n }] }));
  await assert.rejects(claim(bob.address, 'beanie-head', txid(34)), (e: unknown) => e instanceof IdentityError && e.code === 'wrong-amount');
  // the same purchase claimed again, and replayed by someone else: still one
  assert.equal((await claim(alice.address, 'beanie-head', txid(31))).status, 'owned');
  await assert.rejects(claim(bob.address, 'beanie-head', txid(31)), (e: unknown) => e instanceof IdentityError && e.code === 'txid-used');
  const get = async (base: string) => (await (await fetch(base + '/play/stats/kaspa')).json()) as Record<string, unknown>;
  await withHttp(id, async (base) => {
    const a = await get(base);
    assert.deepEqual([a['network'], a['donatedSompi'], a['purchases'], a['minersSompi'], a['txCount']], ['testnet-10', (PRICE + 5n).toString(), 1, '0', 0]);
    // the pending one confirms; the answer is cached up to 15 s
    chain.blue += CONFIRM_DEPTH;
    assert.equal((await claim(alice.address, 'crown-head', txid(32))).status, 'owned');
    assert.equal((await get(base))['purchases'], 1, 'cached');
    now.t += 15_000;
    const b = await get(base);
    assert.deepEqual([b['donatedSompi'], b['purchases']], [(PRICE + 5n + CROWN).toString(), 2]);
  });
});
