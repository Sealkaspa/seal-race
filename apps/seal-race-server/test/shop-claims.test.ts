/**
 * Shop claims that do not settle at once (the Kaspa API down or slow, a payment not deep enough yet, a tab closed while
 * it waited): the server keeps them, checks them again by itself, counts the payment's age from the first claim, and
 * shows them on /play/me; and the daily database snapshot.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CONFIRM_DEPTH, SOMPI_PER_KAS } from '@kasseal/seal-race-net';
import { loadIdentityConfig } from '../src/identity/config.ts';
import type { IdentityConfig } from '../src/identity/config.ts';
import type { L1Tx, TxSource } from '../src/identity/l1.ts';
import { NameLookup } from '../src/identity/names.ts';
import { Identity, PENDING_UNSEEN_MAX, PENDING_UNSEEN_MS } from '../src/identity/service.ts';
import { IdentityError } from '../src/identity/session.ts';
import { DailySnapshots } from '../src/identity/snapshots.ts';
import { IdentityStore } from '../src/identity/store.ts';
import { signKaspaMessage, testKey } from './identity-keys.ts';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const alice = testKey(1);
const bob = testKey(2);
const SHOP = testKey(99).address;
const PRICE = 200n * BigInt(SOMPI_PER_KAS); // the Kaspa Beanie
const DAY = 86_400_000;
const txid = (n: number): string => n.toString(16).padStart(64, '0');

class FlakyChain implements TxSource {
  blue = 1_000_000;
  down = false;
  txs = new Map<string, L1Tx>();
  async tx(t: string): Promise<L1Tx | null> {
    if (this.down) throw new Error('kaspa api 503');
    return this.txs.get(t) ?? null;
  }
  async virtualBlueScore(): Promise<number> {
    if (this.down) throw new Error('kaspa api 503');
    return this.blue;
  }
}

function pay(at: number, from = alice.address, over: Partial<L1Tx> = {}): L1Tx {
  return {
    txid: txid(1), accepted: true, acceptingBlueScore: 1_000_000 - CONFIRM_DEPTH, acceptingTimeMs: at,
    inputs: [{ address: from, amount: 5n * PRICE }], outputs: [{ address: SHOP, amount: PRICE }], ...over,
  };
}

function rig() {
  const now = { t: 1e12 };
  const chain = new FlakyChain();
  const cfg: IdentityConfig = { ...loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'testnet-10' }), dataDir: '', kassealApi: '', shopAddress: SHOP };
  const id = new Identity(cfg, ['https://play.kasseal.com'], { clock: () => now.t, txSource: chain, names: new NameLookup('', fetch, () => now.t) });
  return { now, chain, id };
}

const claim = (id: Identity, who: string, t: string, itemId = 'beanie-head') => id.claim(who, { itemId, txid: t });

test('claims: the Kaspa API down keeps the claim; the server settles it by itself once it is back (no dead end)', async () => {
  const r = rig();
  r.chain.down = true;
  await assert.rejects(claim(r.id, alice.address, txid(1)), /503/);
  assert.equal(r.id.store.pendingClaims(alice.address).length, 1, 'kept');
  assert.deepEqual(r.id.me(alice.address).pendingClaims?.map((c) => c.itemId), ['beanie-head'], '/play/me shows it as confirming');
  // still down: the retry stops at the first upstream error and keeps everything
  assert.deepEqual(await r.id.retryClaims(), { owned: 0, left: 1 });
  // back, the payment is there and deep: the server makes it owned with no tab open
  r.chain.down = false;
  r.chain.txs.set(txid(1), pay(r.now.t - 60_000));
  assert.deepEqual(await r.id.retryClaims(), { owned: 1, left: 0 });
  assert.deepEqual(r.id.store.owned(alice.address), ['beanie-head']);
  assert.deepEqual(r.id.me(alice.address).pendingClaims, []);
  // the tab asking again later gets "owned"
  assert.equal((await claim(r.id, alice.address, txid(1))).status, 'owned');
});

test('claims: a payment not deep enough is kept and becomes owned on a later pass', async () => {
  const r = rig();
  r.chain.txs.set(txid(1), pay(r.now.t - 1_000, alice.address, { acceptingBlueScore: r.chain.blue - 2 }));
  assert.equal((await claim(r.id, alice.address, txid(1))).status, 'pending');
  assert.equal(r.id.store.pendingClaims(alice.address).length, 1);
  r.chain.blue += CONFIRM_DEPTH;
  assert.equal((await r.id.retryClaims()).owned, 1);
});

test('claims: the payment\'s age counts from the first claim (a claim that waited two days is not "too old")', async () => {
  const r = rig();
  const paidAt = r.now.t;
  r.chain.down = true;
  await assert.rejects(claim(r.id, alice.address, txid(1)));
  r.now.t += 2 * DAY; // the API was down for two days
  r.chain.down = false;
  r.chain.txs.set(txid(1), pay(paidAt));
  assert.equal((await claim(r.id, alice.address, txid(1))).status, 'owned');
  // without a kept claim the same old payment is too old (the rule is unchanged)
  r.chain.txs.set(txid(2), pay(paidAt, alice.address, { txid: txid(2), outputs: [{ address: SHOP, amount: 3n * PRICE }] })); // the Ice Crown: 600 KAS
  await assert.rejects(claim(r.id, alice.address, txid(2), 'crown-head'), (e: unknown) => e instanceof IdentityError && e.code === 'too-old');
});

test('claims: refused payments are dropped from the kept list; a txid never seen is dropped after 10 minutes', async () => {
  const r = rig();
  // bob claims alice's payment: refused, nothing kept for bob
  r.chain.txs.set(txid(1), pay(r.now.t));
  await assert.rejects(claim(r.id, bob.address, txid(1)), (e: unknown) => e instanceof IdentityError && e.code === 'wrong-sender');
  assert.equal(r.id.store.pendingClaims(bob.address).length, 0);
  // a txid that never shows up: kept ten minutes, then dropped
  assert.equal((await claim(r.id, bob.address, txid(9))).status, 'pending');
  assert.equal(r.id.store.pendingClaims(bob.address).length, 1);
  r.now.t += PENDING_UNSEEN_MS - 1_000;
  await r.id.retryClaims();
  assert.equal(r.id.store.pendingClaims(bob.address).length, 1, 'not yet');
  r.now.t += 2_000;
  await r.id.retryClaims();
  assert.equal(r.id.store.pendingClaims(bob.address).length, 0);
  // the tab asking again later is told it was not found
  await assert.rejects(claim(r.id, bob.address, txid(9)).then(() => { r.now.t += PENDING_UNSEEN_MS + 1; return claim(r.id, bob.address, txid(9)); }), (e: unknown) => e instanceof IdentityError && e.code === 'not-found');
  // a payment the Kaspa API knows but that is not deep enough yet stays past ten minutes
  r.chain.txs.set(txid(3), pay(r.now.t, alice.address, { txid: txid(3), acceptingBlueScore: r.chain.blue }));
  assert.equal((await claim(r.id, alice.address, txid(3))).status, 'pending');
  r.now.t += PENDING_UNSEEN_MS + 60_000;
  await r.id.retryClaims();
  assert.equal(r.id.store.pendingClaims(alice.address).length, 1);
  assert.ok(r.id.store.pendingClaims(alice.address)[0]!.seenAt !== null);
  // ...even when the API loses it for a while (a day's grace for a txid it once knew)
  r.chain.txs.delete(txid(3));
  r.now.t += PENDING_UNSEEN_MS;
  await r.id.retryClaims();
  assert.equal(r.id.store.pendingClaims(alice.address).length, 1);
});

test('claims: at most 10 unsettled claims per address (random txids cannot pile up)', async () => {
  const r = rig();
  for (let i = 100; i < 110; i++) assert.equal((await claim(r.id, bob.address, txid(i))).status, 'pending');
  await assert.rejects(claim(r.id, bob.address, txid(200)), (e: unknown) => e instanceof IdentityError && e.code === 'too-many-pending');
  // asking again about one already kept is fine
  assert.equal((await claim(r.id, bob.address, txid(105))).status, 'pending');
});

test('claims: never-seen txids are capped over every address; a payment Kaspa knows is always kept', async () => {
  const r = rig();
  for (let i = 0; i < PENDING_UNSEEN_MAX; i++) assert.equal((await claim(r.id, `junk-${Math.floor(i / 10)}`, txid(1_000 + i))).status, 'pending');
  assert.equal(r.id.store.pendingClaimCount(true), PENDING_UNSEEN_MAX);
  // a new never-seen claim is not kept: the tab is told to wait (429) and asks again by itself
  await assert.rejects(claim(r.id, alice.address, txid(5)), (e: unknown) => e instanceof IdentityError && e.status === 429 && e.code === 'busy');
  assert.equal(r.id.store.pendingClaims(alice.address).length, 0);
  // its payment shows up (not deep yet): kept despite the cap; then owned
  r.chain.txs.set(txid(5), pay(r.now.t, alice.address, { txid: txid(5), acceptingBlueScore: r.chain.blue }));
  assert.equal((await claim(r.id, alice.address, txid(5))).status, 'pending');
  assert.equal(r.id.store.pendingClaims(alice.address).length, 1);
  r.chain.blue += CONFIRM_DEPTH;
  assert.equal((await claim(r.id, alice.address, txid(5))).status, 'owned');
  // the junk ages out after ten minutes, a pass of 50 at a time
  r.now.t += PENDING_UNSEEN_MS + 1;
  for (let i = 0; i < PENDING_UNSEEN_MAX / 50; i++) await r.id.retryClaims();
  assert.equal(r.id.store.pendingClaimCount(), 0);
});

test('claims: the retry is fair: payments Kaspa has seen first (newest first), then never-seen ones round robin over addresses', async () => {
  const r = rig();
  // five addresses with ten junk txids each, all claimed before alice's real payment
  for (let a = 0; a < 5; a++) for (let i = 0; i < 10; i++) await claim(r.id, `junk-${a}`, txid(2_000 + a * 10 + i));
  r.now.t += 1_000;
  // alice's payment, claimed before the Kaspa API knew it: kept as never seen, behind fifty older claims
  assert.equal((await claim(r.id, alice.address, txid(1))).status, 'pending');
  r.chain.txs.set(txid(1), pay(r.now.t));
  // oldest first it would wait a pass; round robin it is in the first one
  const order = r.id.store.claimsToRetry(50);
  assert.ok(order.findIndex((c) => c.address === alice.address) < 6, 'one of each address before any address\'s second');
  assert.deepEqual(new Set(order.slice(0, 6).map((c) => c.address)).size, 6);
  assert.equal((await r.id.retryClaims()).owned, 1);
  assert.deepEqual(r.id.store.owned(alice.address), ['beanie-head']);
  // a claim whose transaction the API has seen goes first, the newest seen first
  r.chain.txs.set(txid(2_000), pay(r.now.t, 'junk-0', { txid: txid(2_000), acceptingBlueScore: r.chain.blue }));
  r.now.t += 1_000;
  r.chain.txs.set(txid(2_010), pay(r.now.t, 'junk-1', { txid: txid(2_010), acceptingBlueScore: r.chain.blue }));
  await claim(r.id, 'junk-0', txid(2_000));
  r.now.t += 1_000;
  await claim(r.id, 'junk-1', txid(2_010));
  assert.deepEqual(r.id.store.claimsToRetry(3).slice(0, 2).map((c) => c.txid), [txid(2_010), txid(2_000)]);
  // the rest rotate: the ones just checked go to the back
  const before = r.id.store.claimsToRetry(50).slice(2).map((c) => c.txid);
  await r.id.retryClaims(10);
  const after = r.id.store.claimsToRetry(50).slice(2).map((c) => c.txid);
  assert.notDeepEqual(after.slice(0, 8), before.slice(0, 8));
});

test('claims: per IP, at most 10 new never-seen claims kept (then one a minute), and every ask counts against the claim limit', async () => {
  const r = rig();
  for (let i = 0; i < 10; i++) assert.equal((await r.id.claim(`who-${i}`, { itemId: 'beanie-head', txid: txid(3_000 + i) }, '9.9.9.9')).status, 'pending');
  await assert.rejects(r.id.claim('who-10', { itemId: 'beanie-head', txid: txid(3_010) }, '9.9.9.9'), (e: unknown) => e instanceof IdentityError && e.code === 'busy');
  assert.equal(r.id.store.pendingClaimCount(), 10);
  // asking again about a kept one is fine; another IP is not affected; a minute later one more
  assert.equal((await r.id.claim('who-3', { itemId: 'beanie-head', txid: txid(3_003) }, '9.9.9.9')).status, 'pending');
  assert.equal((await r.id.claim('who-10', { itemId: 'beanie-head', txid: txid(3_010) }, '8.8.8.8')).status, 'pending');
  r.now.t += 60_000;
  assert.equal((await r.id.claim('who-11', { itemId: 'beanie-head', txid: txid(3_011) }, '9.9.9.9')).status, 'pending');
  // over HTTP: the tab's repeated asks about one payment are counted per IP
  const origin = 'https://play.kasseal.com';
  const c = r.id.sessions.challenge({ address: alice.address }, origin);
  const token = r.id.sessions.open({ address: alice.address, nonce: c.nonce, expiresMs: c.expiresMs, signature: signKaspaMessage(alice, c.message) }, origin).token;
  const srv = createServer((req, res) => { void r.id.http(req, res, '7.7.7.7'); });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', () => ok()));
  try {
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const ask = () => fetch(`${base}/play/shop/claim`, { method: 'POST', headers: { origin, 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ itemId: 'beanie-head', txid: txid(4_000) }) });
    const codes: number[] = [];
    for (let i = 0; i < 13; i++) codes.push((await ask()).status);
    assert.deepEqual(codes.slice(0, 12), Array(12).fill(200));
    assert.equal(codes[12], 429);
  } finally {
    await new Promise<void>((ok) => srv.close(() => ok()));
  }
});

test('snapshots: one a UTC day with VACUUM INTO, the last 7 kept, a half-written one replaced', () => {
  const dir = mkdtempSync(join(tmpdir(), 'seal-race-snap-'));
  try {
    const store = new IdentityStore(join(dir, 'data'));
    store.addPurchase({ txid: txid(1), address: alice.address, itemId: 'beanie-head', sompi: PRICE, at: 1 });
    const now = { t: Date.UTC(2026, 11, 1, 12) };
    const snaps = new DailySnapshots(store.db, join(dir, 'data', 'snapshots'), { keep: 7, clock: () => now.t });
    const first = snaps.runOnce();
    assert.ok(first && existsSync(first));
    assert.equal(snaps.runOnce(), null, 'the same day: nothing new');
    // the copy is a working database with the data
    const copy = new DatabaseSync(first!);
    assert.equal((copy.prepare('SELECT COUNT(*) n FROM purchases').get() as { n: number }).n, 1);
    copy.close();
    // a crash left a half-written file for the next day: replaced
    writeFileSync(join(dir, 'data', 'snapshots', `${DailySnapshots.nameOf(now.t + DAY)}.tmp`), 'junk');
    for (let d = 1; d <= 9; d++) {
      now.t += DAY;
      assert.ok(snaps.runOnce());
    }
    const left = snaps.list();
    assert.equal(left.length, 7);
    assert.equal(left[0], DailySnapshots.nameOf(now.t - 6 * DAY));
    assert.equal(left[6], DailySnapshots.nameOf(now.t));
    assert.equal(readdirSync(join(dir, 'data', 'snapshots')).some((f) => f.endsWith('.tmp')), false);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshots: SEAL_RACE_DB_SNAPSHOTS sets how many are kept (7 by default, 0 = none)', () => {
  assert.equal(loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'mainnet' }).snapshotsKeep, 7);
  assert.equal(loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'mainnet', SEAL_RACE_DB_SNAPSHOTS: '0' }).snapshotsKeep, 0);
  assert.equal(loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'mainnet', SEAL_RACE_DB_SNAPSHOTS: '14' }).snapshotsKeep, 14);
});
