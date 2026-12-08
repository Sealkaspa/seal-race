/**
 * Race on Kaspa server modules, against the in-memory FakeNode and the contract vectors:
 * switches, the deposit registry and race gate, the relay's checks, the relay and the fallback ladder, chat records,
 * the keyless sweep, the sponsor (caps, halt), Shop claims by chain read, and the rooms with every switch on. No real
 * node, no network, no keys of value (fresh random test keys).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  DEPOSIT_MIN, DEPOSITS_OPEN_MAX, EMOTES_PER_RECORD_MAX, MIN_KEEP, buildRecord, emotesPayloadFor, roomTag, shopScript, verifyShopGenesis, buildWithdraw, chatPayloadFor, depositAddress, depositScript, encodeMoves, encodeShopReceipt, fromHex, newSecretKey,
  p2pkAddress, p2pkScriptOf, randomBytes16, signInput, toHex, toWire, txidOf, xOnlyPublicKey, splitDeposit, fromWire,
} from '@kasseal/seal-race-net/chain';
import type { ChainTx, DepositState } from '@kasseal/seal-race-net/chain';
import { EMOTE_COIN, EMOTE_FISH, EMOTE_FLOOD_BURST, EMOTE_HEART, PROTOCOL_VERSION, simFingerprint } from '@kasseal/seal-race-net';
import type { ChatLine, ClientMsg, ServerMsg } from '@kasseal/seal-race-net';
import { covenantIdKip20 } from '../../../packages/codec/src/blake2b.ts';
import { anyChain, loadChainConfig } from '../src/identity/chain/config.ts';
import type { ChainConfig } from '../src/identity/chain/config.ts';
import { checkBatch, checkChat, checkEmote, checkRefund } from '../src/identity/chain/checks.ts';
import { DepositError } from '../src/identity/chain/deposits.ts';
import type { Deposit } from '../src/identity/chain/deposits.ts';
import { DevShopLedger } from '../src/identity/chain/devShop.ts';
import { FakeNode } from '../src/identity/chain/fakeNode.ts';
import { ChainGame, countUnmatched } from '../src/identity/chain/game.ts';
import { Ladder } from '../src/identity/chain/ladder.ts';
import { classifyRejection } from '../src/identity/chain/node.ts';
import { ChainRelay } from '../src/identity/chain/relay.ts';
import { LockerTemplate, ShopChain, ShopClaimError, itemsOfOwned } from '../src/identity/chain/shop.ts';
import type { CovTx, ShopChainSource } from '../src/identity/chain/shop.ts';
import { readSponsorKey } from '../src/identity/chain/sponsor.ts';
import { KaspaTotals } from '../src/identity/chain/totals.ts';
import { IdentityStore } from '../src/identity/store.ts';
import type { Identity } from '../src/identity/service.ts';
import { World, testConfig } from './harness.ts';
import { stubRaces } from './stubRace.ts';

const NET = 'testnet-10';
const flush = () => new Promise<void>((r) => setImmediate(r));
async function settle(n = 4): Promise<void> {
  for (let i = 0; i < n; i++) await flush();
}

function chainEnv(over: Record<string, string> = {}): ChainConfig {
  return loadChainConfig({ SEAL_RACE_ON_CHAIN: '1', ...over }, true);
}

class Tab {
  readonly secret = newSecretKey();
  readonly pk = xOnlyPublicKey(this.secret);
  readonly address = p2pkAddress(this.pk, NET);
  readonly session = newSecretKey();
  readonly depositId = randomBytes16();
  state(expiryDaa: bigint, owner: Uint8Array = this.pk): DepositState {
    return { sessionKey: xOnlyPublicKey(this.session), ownerPk: owner, depositId: this.depositId, expiryDaa };
  }
}

interface Rig {
  now: { t: number };
  node: FakeNode;
  store: IdentityStore;
  game: ChainGame;
  sent: { to: string; msg: ServerMsg }[];
}

function rig(over: Record<string, string> = {}, sponsorKey?: Uint8Array, extra: Partial<ConstructorParameters<typeof ChainGame>[1]> = {}): Rig {
  const now = { t: 1_000_000 };
  const node = new FakeNode({ clock: () => now.t, acceptMs: 1_000 });
  const store = new IdentityStore('');
  const sent: { to: string; msg: ServerMsg }[] = [];
  const game = new ChainGame(chainEnv(over), { db: store.db, store, node, network: NET, clock: () => now.t, fundingLookup: (t) => node.txOutputs(t), verifyRetryMs: 0, ...(sponsorKey ? { sponsorKey } : {}), ...extra });
  game.host = { sendTo: (to, msg) => sent.push({ to, msg }), sendRoom: (to, msg) => sent.push({ to: `room:${to}`, msg }) };
  return { now, node, store, game, sent };
}

/** The tab pays a deposit (the fake node takes it as accepted) and registers it. */
async function deposit(r: Rig, tab: Tab, value = DEPOSIT_MIN, mempool = false) {
  const state = tab.state(r.node.daa + 864_000n);
  const txid = toHex(randomBytes16()) + toHex(randomBytes16());
  if (!mempool) r.node.fund(depositScript(state), value, txid);
  const d = await r.game.registry.register({ address: tab.address, txid, depositId: toHex(tab.depositId), sessionPk: toHex(xOnlyPublicKey(tab.session)), expiryDaa: state.expiryDaa.toString() });
  return { d, state, txid };
}

function signedRecord(r: Rig, tab: Tab, payload: Uint8Array) {
  const d = r.game.registry.openOf(tab.address)!;
  const b = buildRecord({ coin: d.head!, payload });
  return { tx: signInput(b.tx, 0, tab.session), txid: b.txid };
}

/** The same player in another browser: the same wallet, a fresh session key and deposit id. */
function otherBrowser(tab: Tab): Tab {
  return Object.assign(Object.create(Tab.prototype) as Tab, tab, { session: newSecretKey(), depositId: randomBytes16() });
}

/** A record on a given deposit's coin 0, signed with that browser's session key. */
function recordOn(d: Deposit, tab: Tab, payload: Uint8Array) {
  const b = buildRecord({ coin: d.head!, payload });
  return { tx: signInput(b.tx, 0, tab.session), txid: b.txid };
}

const moves = (raceId: Uint8Array, seat: number, k: number, list: [number, number][]) => encodeMoves({ raceId, seat, k, moves: list.map(([tick, action]) => ({ tick, action })) });

// ---------------------------------------------------------------- switches

test('chain switches: everything off by default, off without identity, validated when on', () => {
  const off = loadChainConfig({}, true);
  assert.equal(anyChain(off), false);
  assert.equal(off.onChain || off.walletRequired || off.chatOnChain || off.sweep || off.shop.enabled, false);
  assert.equal(off.sponsor.keyFile, '');
  const noId = loadChainConfig({ SEAL_RACE_ON_CHAIN: '1', SEAL_RACE_WALLET_REQUIRED: '1', SEAL_RACE_CHAT_ON_CHAIN: '1' }, false);
  assert.equal(anyChain(noId), false, 'no network configured: everything stays off');
  const on = chainEnv({ SEAL_RACE_CHAT_ON_CHAIN: '1', SEAL_RACE_CHAIN_SWEEP: '1', SEAL_RACE_SPONSOR_KEY_FILE: '/k' });
  assert.ok(on.onChain && on.chatOnChain && on.sweep);
  assert.equal(on.sponsor.keyFile, '/k');
  assert.deepEqual([on.tpsMax, on.sponsor.total, on.sponsor.daily, on.sponsor.concurrent, on.sponsor.chatLines], [60, 100, 30, 15, 10]);
  assert.equal(on.startRungMs, 0, 'every move a transaction by default');
  assert.equal(on.lane, '', 'native unless the lane switch is set');
  assert.equal(loadChainConfig({ SEAL_RACE_CHAT_ON_CHAIN: '1' }, true).chatOnChain, false, 'chat on chain needs ON_CHAIN');
  assert.throws(() => chainEnv({ SEAL_RACE_DEPOSIT_SOMPI: '1000' }), /0\.5 KAS/);
  assert.throws(() => chainEnv({ SEAL_RACE_CHAIN_LANE: '00'.repeat(20) }), /lane/);
  assert.equal(chainEnv({ SEAL_RACE_CHAIN_LANE: '5E'.repeat(20) }).lane, '5e'.repeat(20));
  assert.throws(() => chainEnv({ SEAL_RACE_CHAIN_START_RUNG_MS: '2000' }), /RUNG/);
  assert.throws(() => loadChainConfig({ SEAL_RACE_SHOP_CONTRACT: '1', SEAL_RACE_SHOP_ID: 'x' }, true), /SHOP_ID/);
  assert.throws(() => readSponsorKey('x', () => 'not a key'), /64 hex/);
  assert.equal(readSponsorKey('x', () => ` ${'ab'.repeat(32)}\n`).length, 32);
});

// ---------------------------------------------------------------- deposits

test('deposits: register (live, pending, failed, too small), the same deposit twice, the race gate', async () => {
  const r = rig();
  const a = new Tab();
  const { d } = await deposit(r, a);
  assert.equal(d.status, 'live');
  assert.equal(d.head?.value, DEPOSIT_MIN);
  assert.equal(d.scriptAddress, depositAddress(d.state, NET));
  assert.ok(r.game.gate(a.address).ok);
  // the same deposit (session key, id) with another funding transaction is not a second deposit
  await assert.rejects(deposit(r, a), (e: unknown) => e instanceof DepositError && e.code === 'deposit-used');
  // a deposit whose funding is not seen yet is pending, races at once (the funding lands in about a second), fails after 60 s
  const b = new Tab();
  const pb = await deposit(r, b, DEPOSIT_MIN, true);
  assert.equal(pb.d.status, 'pending');
  assert.ok(r.game.gate(b.address).ok);
  r.now.t += 61_000;
  await r.game.registry.refresh(pb.d);
  assert.equal(pb.d.status, 'failed');
  assert.equal(r.game.registry.openOf(b.address), null);
  // a funding output below the game's minimum is refused once seen
  const c = new Tab();
  await assert.rejects(deposit(r, c, DEPOSIT_MIN - 1n), (e: unknown) => e instanceof DepositError && e.code === 'deposit-small');
  // any amount from 0.5 KAS up: 5,000 KAS
  const big = new Tab();
  assert.equal((await deposit(r, big, 500_000_000_000n)).d.head?.value, 500_000_000_000n);
  // a bad expiry, a bad key
  const e = new Tab();
  await assert.rejects(r.game.registry.register({ address: e.address, txid: 'aa'.repeat(32), depositId: toHex(e.depositId), sessionPk: toHex(xOnlyPublicKey(e.session)), expiryDaa: (r.node.daa + 1_000_000n).toString() }), /expiry/);
  // a payment registered late (hours after its expiry was handed out) is still recorded; the gate shuts near the expiry
  const lateTab = new Tab();
  const lateState = lateTab.state(r.node.daa + 20_000n);
  r.node.fund(depositScript(lateState), DEPOSIT_MIN, 'cd'.repeat(32));
  const lateD = await r.game.registry.register({ address: lateTab.address, txid: 'cd'.repeat(32), depositId: toHex(lateTab.depositId), sessionPk: toHex(xOnlyPublicKey(lateTab.session)), expiryDaa: lateState.expiryDaa.toString() });
  assert.equal(lateD.status, 'live');
  r.game.registry.virtualDaa = r.node.daa;
  assert.deepEqual(r.game.gate(lateTab.address), { ok: false, reason: 'expired' });
  r.game.registry.virtualDaa = null;
  await assert.rejects(r.game.registry.register({ address: e.address, txid: 'aa'.repeat(32), depositId: 'zz', sessionPk: toHex(xOnlyPublicKey(e.session)), expiryDaa: (r.node.daa + 864_000n).toString() }), /depositId/);
  // the gate: no deposit, and below 0.21 KAS
  assert.deepEqual(r.game.gate(new Tab().address), { ok: false, reason: 'no-deposit' });
  const low = new Tab();
  await deposit(r, low);
  r.game.registry.openOf(low.address)!.head = { ...r.game.registry.openOf(low.address)!.head!, value: 20_000_000n };
  assert.deepEqual(r.game.gate(low.address), { ok: false, reason: 'top-up' });
});

test('deposits: the registry survives a restart (SQLite + the node\'s UTXO set)', async () => {
  const r = rig();
  const a = new Tab();
  await deposit(r, a);
  const again = new ChainGame(chainEnv(), { db: r.store.db, store: r.store, node: r.node, network: NET, clock: () => r.now.t });
  const d = again.registry.openOf(a.address)!;
  assert.ok(d);
  assert.equal(d.head, null, 'the coin comes from the node, not the database');
  await again.registry.refresh(d);
  assert.equal((d as { head: { value: bigint } | null }).head?.value, DEPOSIT_MIN);
});

test('deposits: after a restart every open deposit gets its coins from the node at start (not "0 KAS", not shut out of the gate)', async () => {
  const r = rig();
  const a = new Tab();
  await deposit(r, a);
  const b = otherBrowser(a);
  await deposit(r, b, 2n * DEPOSIT_MIN);
  const again = new ChainGame(chainEnv(), { db: r.store.db, store: r.store, node: r.node, network: NET, clock: () => r.now.t });
  const before = (await again.http('GET', '/play/deposit', a.address, null, '1.1.1.1')) as { deposits: { valueSompi: string }[] };
  assert.deepEqual(before.deposits.map((d) => d.valueSompi), ['0', '0'], 'read from the database: no coin yet');
  assert.equal(again.gate(a.address).ok, false);
  again.start();
  await new Promise((res) => setTimeout(res, 10));
  const after = (await again.http('GET', '/play/deposit', a.address, null, '1.1.1.1')) as { deposits: { valueSompi: string }[] };
  assert.deepEqual(after.deposits.map((d) => d.valueSompi).sort(), [DEPOSIT_MIN.toString(), (2n * DEPOSIT_MIN).toString()].sort());
  assert.ok(again.gate(a.address).ok);
  again.stop();
});

test('deposits: a refresh that finds nothing at the address keeps the stored coin heads (a node still syncing)', async () => {
  const r = rig();
  const a = new Tab();
  const { d } = await deposit(r, a);
  const empty = new FakeNode({ clock: () => r.now.t, acceptMs: 1_000 }); // a node that has nothing yet
  const again = new ChainGame(chainEnv(), { db: r.store.db, store: r.store, node: empty, network: NET, clock: () => r.now.t });
  const d2 = again.registry.openOf(a.address)!;
  await again.registry.refresh(d2);
  assert.equal(d2.coins.length, 0);
  const row = r.store.db.prepare('SELECT coin FROM deposits WHERE id = ?').get(d.id) as { coin: string | null };
  assert.ok(row.coin, 'the stored heads stay');
});

test('GET /play/deposit/wallet: the signed-in wallet\'s own coins from the node (the tab checks a payment can be built)', async () => {
  const r = rig();
  const a = new Tab();
  r.node.fund(p2pkScriptOf(a.pk), 27_200_000n);
  r.node.fund(p2pkScriptOf(a.pk), 73_160_000n);
  r.node.fund(p2pkScriptOf(new Tab().pk), 5_000_000_000n); // someone else's
  const w = (await r.game.http('GET', '/play/deposit/wallet', a.address, null, '1.1.1.1')) as { coins: string[]; more: boolean; utxos: { txid: string; index: number; amount: string; daaScore: string }[] };
  assert.deepEqual(w.coins.sort(), ['27200000', '73160000']);
  assert.equal(w.more, false);
  // the same coins with their outpoints (a Kastle payment is built from them in the tab)
  assert.deepEqual(w.utxos.map((u) => u.amount).sort(), ['27200000', '73160000']);
  for (const u of w.utxos) {
    assert.match(u.txid, /^[0-9a-f]{64}$/);
    assert.ok(Number.isInteger(u.index) && u.index >= 0);
    assert.match(u.daaScore, /^\d+$/);
  }
});

test('deposits: coins are tracked by outpoint (a coin paid to the address by someone else never becomes the head); the gate closes an hour before expiry', async () => {
  const r = rig();
  const a = new Tab();
  const { d, state } = await deposit(r, a);
  const own = d.head!;
  // a stranger pays a bigger coin to the same deposit address, accepted and watched
  r.node.fund(depositScript(state), 7n * DEPOSIT_MIN);
  await r.game.registry.refresh(d);
  assert.deepEqual(d.head?.outpoint, own.outpoint, 'the head is still the funding coin');
  assert.equal(d.head?.value, DEPOSIT_MIN);
  // expiry: the gate closes EXPIRY_MARGIN_DAA (about 1 h) before, records stop at the expiry, a withdraw still goes
  r.game.registry.virtualDaa = state.expiryDaa - 36_001n;
  assert.ok(r.game.gate(a.address).ok);
  r.game.registry.virtualDaa = state.expiryDaa - 36_000n;
  assert.deepEqual(r.game.gate(a.address), { ok: false, reason: 'expired' });
  assert.equal(r.game.registry.canChat(a.address, 10), false);
  r.game.registry.virtualDaa = state.expiryDaa;
  const raceId = fromHex(r.game.raceStart('X', 1, [{ seat: 0, address: a.address }], () => 0).get(0)!.raceId);
  const acks: ServerMsg[] = [];
  const rec = signedRecord(r, a, moves(raceId, 0, 0, [[1, 0]]));
  r.game.onTx({ address: a.address, playerId: 'p', room: 'X', seat: 0 }, { t: 'chainTx', kind: 'batch', id: 1, race: 1, tx: toWire(rec.tx) }, (m) => acks.push(m));
  const w = signInput(buildWithdraw({ coin: d.head! }).tx, 0, a.session);
  r.game.onTx({ address: a.address, playerId: 'p', room: 'X', seat: 0 }, { t: 'chainTx', kind: 'refund', id: 2, tx: toWire(w) }, (m) => acks.push(m));
  assert.deepEqual(acks.map((m) => (m as { reason?: string }).reason ?? 'ok'), ['no-deposit', 'ok']);
});

test('game: a deep chain of unaccepted records on one coin steps the room down the ladder', async () => {
  const r = rig({ SEAL_RACE_CHAIN_DEPTH_TRIGGER: '3' });
  const a = new Tab();
  await deposit(r, a);
  const raceId = fromHex(r.game.raceStart('DEEP', 1, [{ seat: 0, address: a.address }], () => 1_000).get(0)!.raceId);
  for (let k = 0; k < 3; k++) {
    const rec = signedRecord(r, a, moves(raceId, 0, k, [[10 + k, 0]]));
    r.game.onTx({ address: a.address, playerId: 'p', room: 'DEEP', seat: 0 }, { t: 'chainTx', kind: 'batch', id: k, race: 1, tx: toWire(rec.tx) }, () => {});
  }
  assert.equal(r.game.ladder.rungOf('DEEP', r.now.t), 0);
  r.game.tick();
  assert.equal(r.game.ladder.rungOf('DEEP', r.now.t), 1_000, 'depth 3 (nothing accepted yet): one rung down');
  assert.ok(r.sent.some((m) => m.to === 'room:DEEP' && m.msg.t === 'chainCadence'));
});

test('deposits: three coins at one address, each its own chain; the gate sums them; withdraw and reclaim coin by coin', async () => {
  const r = rig({ SEAL_RACE_CHAIN_PENDING_PER_COIN: '2' });
  const a = new Tab();
  const state = a.state(r.node.daa + 864_000n);
  const txid = 'ab'.repeat(32);
  const values = splitDeposit(100_010_000n, 3);
  values.forEach((v, i) => r.node.fund(depositScript(state), v, txid, i));
  r.node.fund(p2pkScriptOf(a.pk), 30_000_000n, 'cd'.repeat(32), 3); // the change: not a coin
  const d = await r.game.registry.register({ address: a.address, txid, depositId: toHex(a.depositId), sessionPk: toHex(xOnlyPublicKey(a.session)), expiryDaa: state.expiryDaa.toString() });
  assert.equal(d.status, 'live');
  assert.deepEqual(d.coins.map((c) => [c.slot, c.head?.value]), values.map((v, i) => [i, v]));
  assert.equal(d.value, 100_010_000n);
  const w0 = r.game.registry.wire(d);
  assert.equal(w0.valueSompi, '100010000');
  assert.equal(w0.coins?.length, 3);
  assert.equal(w0.racesLeft, 3, '0.64 KAS above the three floors');
  assert.deepEqual(r.game.gate(a.address), { ok: true });
  const raceId = fromHex(r.game.raceStart('C3', 1, [{ seat: 0, address: a.address }], () => 1_000).get(0)!.raceId);
  const acks: ServerMsg[] = [];
  const send = (tx: ChainTx, id: number, kind: 'batch' | 'refund' = 'batch') => r.game.onTx({ address: a.address, playerId: 'p', room: 'C3', seat: 0 }, { t: 'chainTx', kind, id, tx: toWire(tx), race: 1 }, (m) => acks.push(m));
  // round robin: one record on each coin at once, then a second on each; the per-coin cap (2) is per coin
  let k = 0;
  for (let round = 0; round < 2; round++) {
    for (const c of d.coins) {
      const b = buildRecord({ coin: c.head!, payload: moves(raceId, 0, k, [[10 + k, 0]]) });
      k++;
      send(signInput(b.tx, 0, a.session), k);
    }
  }
  assert.deepEqual(acks.map((m) => (m as { ok: boolean }).ok), [true, true, true, true, true, true], 'six records in flight: two per coin');
  const extra = buildRecord({ coin: d.coins[1]!.head!, payload: moves(raceId, 0, k, [[30, 0]]) });
  send(signInput(extra.tx, 0, a.session), 99);
  assert.equal((acks.at(-1) as { reason: string }).reason, 'rate', 'a third on one coin waits');
  // a record spending a coin someone else paid to the address is not ours
  const stranger = r.node.fund(depositScript(state), 50_000_000n);
  const foreign = buildRecord({ coin: { outpoint: stranger.outpoint, value: stranger.amount, state }, payload: moves(raceId, 0, 50, [[40, 0]]) });
  send(signInput(foreign.tx, 0, a.session), 100);
  assert.equal((acks.at(-1) as { reason: string }).reason, 'not-your-coin');
  await settle();
  r.now.t += 1_000;
  r.node.step();
  r.now.t += 1_000;
  r.node.step();
  assert.equal(r.sent.filter((m) => m.msg.t === 'chainLanded').length, 6, 'each coin\'s chain lands, parent then child');
  assert.ok(d.coins.every((c) => c.accepted?.outpoint.txid === c.head?.outpoint.txid));
  // "Get it back now": one reclaim per coin, chained on the owner's change
  r.node.fund(p2pkScriptOf(a.pk), 200_000_000n, 'ef'.repeat(32), 0);
  const or = await r.game.ownerRefund(a.address, '');
  assert.equal(or.reclaims.length, 3);
  assert.equal(BigInt(or.totalSompi), d.value);
  assert.equal(fromWire(or.reclaims[1]!.tx).inputs[1]!.outpoint.txid, or.reclaims[0]!.txid, 'the second reclaim is funded by the first one\'s change');
  // withdraw coin by coin: closing after the first, refunded when all three landed
  for (const [i, c] of d.coins.entries()) {
    send(signInput(buildWithdraw({ coin: c.head! }).tx, 0, a.session), 200 + i, 'refund');
    assert.equal((acks.at(-1) as { ok: boolean }).ok, true);
    assert.equal(d.status, 'closing');
  }
  const late = buildRecord({ coin: d.coins[0]!.head!, payload: moves(raceId, 0, 60, [[50, 0]]) });
  send(signInput(late.tx, 0, a.session), 300);
  assert.equal((acks.at(-1) as { reason: string }).reason, 'no-deposit', 'a closing deposit takes no more records');
  await settle();
  r.now.t += 1_000;
  r.node.settle();
  assert.equal(d.status, 'refunded');
  assert.equal(r.game.registry.openOf(a.address), null);
});

test('deposits: a pending deposit races at once (counted as its minimum in two coins); a coin below the floor fails it', async () => {
  const r = rig();
  const a = new Tab();
  const state = a.state(r.node.daa + 864_000n);
  await r.game.registry.register({ address: a.address, txid: '12'.repeat(32), depositId: toHex(a.depositId), sessionPk: toHex(xOnlyPublicKey(a.session)), expiryDaa: state.expiryDaa.toString() });
  assert.deepEqual(r.game.gate(a.address), { ok: true });
  const b = new Tab();
  const sb = b.state(r.node.daa + 864_000n);
  r.node.fund(depositScript(sb), 40_000_000n, '34'.repeat(32), 0);
  r.node.fund(depositScript(sb), 12_000_000n, '34'.repeat(32), 1);
  await assert.rejects(r.game.registry.register({ address: b.address, txid: '34'.repeat(32), depositId: toHex(b.depositId), sessionPk: toHex(xOnlyPublicKey(b.session)), expiryDaa: sb.expiryDaa.toString() }), (e: unknown) => e instanceof DepositError && e.code === 'deposit-small');
});

test('http: withdraw one coin through the checks; the dev routes exist only with the dev fake node; the dev Shop ledger', async () => {
  const r = rig();
  const a = new Tab();
  const { d } = await deposit(r, a);
  assert.equal(await r.game.http('POST', '/play/dev/faucet', a.address, {}, '1.1.1.1'), null, 'no dev routes on a server without the dev node');
  const thief = { ...buildWithdraw({ coin: d.head! }).tx };
  const bad = await r.game.withdrawHttp(a.address, toWire(signInput(thief, 0, newSecretKey())));
  assert.equal(bad.ok, true, 'the relay checks shapes; the node (the contract) refuses a wrong signature');
  const r2 = rig();
  const b = new Tab();
  const { d: d2 } = await deposit(r2, b);
  const w = await r2.game.withdrawHttp(b.address, toWire(signInput(buildWithdraw({ coin: d2.head! }).tx, 0, b.session)));
  assert.deepEqual([w.ok, typeof w.txid], [true, 'string']);
  assert.equal(d2.status, 'closing');
  assert.equal((await r2.game.withdrawHttp(new Tab().address, toWire(signInput(buildWithdraw({ coin: d2.head ?? d2.coins[0]!.accepted! }).tx, 0, b.session)))).reason, 'no-deposit', 'not the signed-in address\'s deposit');
  // the dev node's routes: a faucet, the wallet's coins, broadcast
  const now = { t: 1_000_000 };
  const node = new FakeNode({ clock: () => now.t });
  const store = new IdentityStore('');
  const dev = new ChainGame(chainEnv(), { db: store.db, store, node, network: NET, clock: () => now.t, devNode: node, devShop: new DevShopLedger(node, () => now.t) });
  await dev.http('POST', '/play/dev/faucet', b.address, {}, 'x');
  const u = (await dev.http('GET', '/play/dev/utxos', b.address, null, 'x')) as { utxos: { amount: string }[] };
  assert.equal(u.utxos.length, 1);
  assert.equal(u.utxos[0]!.amount, '100000000000');
  const ledger = new DevShopLedger(node, () => now.t);
  assert.equal((await ledger.utxos(ledger.shopAddress))[0]!.covenantId, ledger.shopId);
  assert.equal(verifyShopGenesis((await ledger.genesisTx(ledger.shopId))!, ledger.shopId, fromHex(ledger.genesisSpk)), undefined, 'the dev Shop passes the S genesis check');
  assert.throws(() => ledger.submit({ inputs: [{ transactionId: 'ab'.repeat(32), index: 0 }], outputs: [] }), (e: unknown) => e instanceof DepositError && e.code === 'shop-moved');
});

// ---------------------------------------------------------------- checks

test('relay checks: batches, chat lines and refunds of this player only', async () => {
  const r = rig();
  const a = new Tab();
  const { d } = await deposit(r, a);
  const raceId = randomBytes16();
  const ok = signedRecord(r, a, moves(raceId, 2, 0, [[100, 0], [140, 2]]));
  const coins = [d.head, d.accepted];
  const ctx = { coins, raceId, seat: 2, lane: '', maxTick: 500 };
  const good = checkBatch(ok.tx, ctx);
  assert.ok(good.ok && good.moves === 2);
  assert.equal(checkBatch(ok.tx, { ...ctx, seat: 3 }).ok, false);
  assert.deepEqual((checkBatch(ok.tx, { ...ctx, raceId: randomBytes16() }) as { reason: string }).reason, 'wrong-race');
  assert.deepEqual((checkBatch(ok.tx, { ...ctx, maxTick: 120 }) as { reason: string }).reason, 'bad-payload');
  assert.deepEqual((checkBatch(ok.tx, { ...ctx, coins: [null] }) as { reason: string }).reason, 'not-your-coin');
  assert.deepEqual((checkBatch(ok.tx, { ...ctx, lane: '5e'.repeat(20) }) as { reason: string }).reason, 'bad-shape', 'the lane switch on: native records refused');
  const back = signedRecord(r, a, moves(raceId, 2, 0, [[140, 0], [100, 2]]));
  assert.equal((checkBatch(back.tx, ctx) as { reason: string }).reason, 'bad-payload', 'ticks go backwards');
  const flopBad = signedRecord(r, a, moves(raceId, 2, 0, [[100, 8]]));
  assert.equal((checkBatch(flopBad.tx, ctx) as { reason: string }).reason, 'bad-payload', 'flop-bad is not a press');
  // codes 9 and 10 (a retired track's orphan pick and hop release) are not moves any more
  const orphan = signedRecord(r, a, moves(raceId, 2, 0, [[100, 9]]));
  assert.equal((checkBatch(orphan.tx, ctx) as { reason: string }).reason, 'bad-payload', 'code 9 is not a move');
  const release = signedRecord(r, a, moves(raceId, 2, 0, [[100, 4], [118, 10]]));
  assert.equal((checkBatch(release.tx, ctx) as { reason: string }).reason, 'bad-payload', 'code 10 is not a move');
  const hop = signedRecord(r, a, moves(raceId, 2, 0, [[100, 4]]));
  const hp = checkBatch(hop.tx, ctx);
  assert.ok(hp.ok && hp.moves === 1, 'a hop is recorded');
  // a record paying a thief is refused by the contract rules before anything else
  const thief = p2pkScriptOf(xOnlyPublicKey(newSecretKey()));
  const stolen = { ...ok.tx, outputs: [{ value: ok.tx.outputs[0]!.value, spk: thief }] };
  assert.equal((checkBatch(stolen, ctx) as { reason: string }).reason, 'bad-shape');
  // chat: the exact payload of the accepted line
  const salt = randomBytes16();
  const expected = chatPayloadFor(salt, a.address, 4, { text: 'gg' });
  const chat = signedRecord(r, a, expected);
  assert.ok(checkChat(chat.tx, { coins, expected, lane: '' }).ok);
  assert.equal((checkChat(chat.tx, { coins, expected: chatPayloadFor(salt, a.address, 4, { text: 'gg!' }), lane: '' }) as { reason: string }).reason, 'wrong-line');
  // refund: a withdraw to the owner
  const w = signInput(buildWithdraw({ coin: d.head! }).tx, 0, a.session);
  assert.ok(checkRefund(w, coins).ok);
  assert.equal(checkRefund(ok.tx, coins).ok, false, 'a record is not a refund');
});

test('relay checks: an emote record names this room\'s tag and only emotes this player sent here, not yet recorded', async () => {
  const r = rig();
  const a = new Tab();
  const { d } = await deposit(r, a);
  const coins = [d.head, d.accepted];
  const salt = randomBytes16();
  // what the server relayed from this player: seq 4 a Fish Snack, seq 6 a Heart
  const sent = new Map([[4, EMOTE_FISH], [6, EMOTE_HEART]]);
  const mine = (list: readonly { seq: number; emote: number }[]) => list.every((e) => sent.get(e.seq) === e.emote);
  const ctx = { coins, roomTag: roomTag(salt), mine, lane: '' };
  const one = signedRecord(r, a, emotesPayloadFor(salt, [{ seq: 4, emote: EMOTE_FISH }]));
  const ok = checkEmote(one.tx, ctx);
  assert.ok(ok.ok && ok.emotes.length === 1 && ok.fee > 0n);
  const both = checkEmote(signedRecord(r, a, emotesPayloadFor(salt, [{ seq: 4, emote: EMOTE_FISH }, { seq: 6, emote: EMOTE_HEART }])).tx, ctx);
  assert.ok(both.ok && both.emotes.length === 2, 'a merged burst is one record');
  const reason = (tx: ChainTx, c = ctx) => (checkEmote(tx, c) as { reason?: string }).reason;
  assert.equal(reason(signedRecord(r, a, emotesPayloadFor(salt, [{ seq: 4, emote: EMOTE_COIN }])).tx), 'wrong-emote', 'another emote than the one relayed');
  assert.equal(reason(signedRecord(r, a, emotesPayloadFor(salt, [{ seq: 5, emote: EMOTE_FISH }])).tx), 'wrong-emote', 'a seq this player did not send (someone else\'s)');
  assert.equal(reason(signedRecord(r, a, emotesPayloadFor(salt, [{ seq: 4, emote: EMOTE_FISH }, { seq: 5, emote: EMOTE_FISH }])).tx), 'wrong-emote', 'one forged emote spoils the record');
  assert.equal(reason(signedRecord(r, a, emotesPayloadFor(randomBytes16(), [{ seq: 4, emote: EMOTE_FISH }])).tx), 'wrong-emote', 'another room\'s tag');
  assert.equal(reason(signedRecord(r, a, chatPayloadFor(salt, a.address, 4, { text: 'gg' })).tx), 'bad-payload', 'a chat line is not an emote record');
  assert.equal(reason(one.tx, { ...ctx, coins: [null] }), 'not-your-coin');
  assert.equal(reason(one.tx, { ...ctx, lane: '5e'.repeat(20) }), 'bad-shape');
  const thief = p2pkScriptOf(xOnlyPublicKey(newSecretKey()));
  assert.equal(reason({ ...one.tx, outputs: [{ value: one.tx.outputs[0]!.value, spk: thief }] }), 'bad-shape', 'the contract rules first');
  void EMOTES_PER_RECORD_MAX;
});

// ---------------------------------------------------------------- relay and ladder

test('relay: submit, landing time from the node\'s notification, node down, queue full, lost transactions', async () => {
  const now = { t: 0 };
  const node = new FakeNode({ clock: () => now.t, acceptMs: 1_100 });
  const ladder = new Ladder({ tpsMax: 60 });
  const relay = new ChainRelay(node, ladder, { queueMax: 2, ceilingTps: 90, clock: () => now.t, landTimeoutMs: 10_000 });
  node.onChange = (c) => relay.onUtxoChange(c);
  const tab = new Tab();
  const state = tab.state(node.daa + 864_000n);
  const u = node.fund(depositScript(state), DEPOSIT_MIN);
  node.watch([depositAddress(state, NET)]);
  const b = buildRecord({ coin: { outpoint: u.outpoint, value: u.amount, state }, payload: moves(randomBytes16(), 0, 0, [[1, 0]]) });
  const tx = signInput(b.tx, 0, tab.session);
  const landed: number[] = [];
  assert.equal(relay.enqueue({ tx, txid: b.txid, kind: 'batch', room: 'R', spends: `${u.outpoint.txid}:0`, onLanded: (ms) => landed.push(ms) }), null);
  await settle();
  assert.equal(node.mempool.size, 1);
  now.t = 1_100;
  node.step();
  assert.deepEqual(landed, [1_100]);
  assert.equal(relay.landingPercentiles().p50, 1_100);
  // a child of a pending parent is relayed at once and lands after it (chaining, never waiting)
  const b2 = buildRecord({ coin: b.next!, payload: moves(randomBytes16(), 0, 1, [[2, 1]]) });
  const b3 = buildRecord({ coin: b2.next!, payload: moves(randomBytes16(), 0, 2, [[3, 1]]) });
  const lost: string[] = [];
  relay.enqueue({ tx: signInput(b2.tx, 0, tab.session), txid: b2.txid, kind: 'batch', room: 'R', spends: `${b.txid}:0`, onLanded: (ms) => landed.push(ms) });
  relay.enqueue({ tx: signInput(b3.tx, 0, tab.session), txid: b3.txid, kind: 'batch', room: 'R', spends: `${b2.txid}:0`, onLanded: (ms) => landed.push(ms), onLost: (w) => lost.push(w) });
  await settle();
  assert.equal(node.mempool.size, 2);
  now.t += 1_100;
  node.settle();
  assert.equal(landed.length, 3);
  // node down: refused at once, the ladder hears trouble
  node.setDown(true);
  assert.equal(relay.enqueue({ tx, txid: 'x', kind: 'batch', room: 'R', spends: 'x:0' }), 'node-down');
  node.setDown(false);
  // a double spend the node refuses is lost (the tab rebuilds)
  relay.enqueue({ tx, txid: b.txid, kind: 'batch', room: 'R', spends: `${u.outpoint.txid}:0`, onLost: (w) => lost.push(w) });
  await settle();
  assert.deepEqual(lost, ['rejected']);
  // a transaction the network loses is dropped after the timeout
  const b4 = buildRecord({ coin: b3.next!, payload: moves(randomBytes16(), 0, 3, [[4, 1]]) });
  node.dropping.add(b4.txid);
  relay.enqueue({ tx: signInput(b4.tx, 0, tab.session), txid: b4.txid, kind: 'batch', room: 'R', spends: `${b3.txid}:0`, onLost: (w) => lost.push(w) });
  await settle();
  now.t += 11_000;
  relay.expire();
  assert.deepEqual(lost, ['rejected', 'dropped']);
  // the queue is bounded
  node.latencyMs = 0;
  const big = new ChainRelay(node, ladder, { queueMax: 1, ceilingTps: 1, clock: () => now.t });
  big.enqueue({ tx, txid: 'a', kind: 'batch', room: 'R', spends: 'a:0' });
  assert.equal(big.enqueue({ tx, txid: 'b', kind: 'batch', room: 'R', spends: 'b:0' }), null);
  assert.equal(big.enqueue({ tx, txid: 'c', kind: 'batch', room: 'R', spends: 'c:0' }), 'queue-full');
  assert.equal(classifyRejection('transaction input already spent by transaction x in the mempool'), 'spent');
  assert.equal(classifyRejection('fee is below the minimum relay fee'), 'fee');
});

test('ladder: every move by default, down the ladder under load or slow landings, back up after calm', () => {
  const l = new Ladder({ tpsMax: 10 });
  const changes: [string, number][] = [];
  l.onChange = (room, ms) => changes.push([room, ms]);
  let t = 0;
  assert.equal(l.rungOf('A', t), 0);
  l.racing('A', 10, t);
  // 15 tx/s server-wide: above the cap of 10 → one rung down per 5 s
  for (; t < 12_000; t += 100) {
    for (let i = 0; i < 1.5; i++) l.submitted(t);
    l.submitted(t);
    if (t % 1_000 === 0) l.tick(t, true);
  }
  assert.deepEqual(changes.map(([, ms]) => ms), [1_000, 3_000]);
  // slow landings in room B push only B down
  l.landed('B', 4_000, t);
  l.tick(t, true);
  assert.equal(l.rungOf('B', t), 1_000);
  // the node down: every room one rung down
  t += 6_000;
  l.tick(t, false);
  assert.equal(l.rungOf('B', t), 3_000);
  assert.equal(l.rungOf('A', t), 6_000);
  // calm for 30 s with fast landings and room to spare: back up one rung at a time
  for (const want of [3_000, 1_000, 0]) {
    t += 31_000;
    l.landed('A', 900, t);
    l.tick(t, true);
    assert.equal(l.rungOf('A', t), want);
  }
  assert.equal(Object.values(l.histogram()).reduce((a, b) => a + b, 0), 2);
});

// ---------------------------------------------------------------- the game: races, chat, refunds

test('game: a race on chain: chain id and rung, records relayed and chained, landed, results compared with the log', async () => {
  const r = rig();
  const a = new Tab();
  await deposit(r, a);
  const seats = r.game.raceStart('ROOM', 1, [{ seat: 0, address: a.address }, { seat: 1, address: null }], () => 300);
  const w = seats.get(0)!;
  assert.equal(w.cadenceMs, 0);
  assert.equal(seats.get(1)!.paused, true, 'no deposit: the race goes on unrecorded for that seat');
  const raceId = fromHex(w.raceId);
  const acks: ServerMsg[] = [];
  const send = (kind: 'batch' | 'chat' | 'refund', tx: ReturnType<typeof signedRecord>['tx'], id: number, extra: Partial<Extract<ClientMsg, { t: 'chainTx' }>> = {}) =>
    r.game.onTx({ address: a.address, playerId: 'p1', room: 'ROOM', seat: 0 }, { t: 'chainTx', kind, id, tx: toWire(tx), race: 1, ...extra }, (m) => acks.push(m));
  // every move its own record, chained on the pending head
  const m1 = signedRecord(r, a, moves(raceId, 0, 0, [[200, 0]]));
  send('batch', m1.tx, 1);
  const m2 = signedRecord(r, a, moves(raceId, 0, 1, [[230, 2]]));
  send('batch', m2.tx, 2);
  assert.deepEqual(acks.map((m) => (m as { ok: boolean }).ok), [true, true]);
  assert.equal(r.game.registry.openOf(a.address)!.head!.outpoint.txid, m2.txid, 'the head follows the pending chain');
  await settle();
  r.now.t += 1_000;
  r.node.settle();
  const landed = r.sent.filter((s) => s.msg.t === 'chainLanded');
  assert.equal(landed.length, 2);
  assert.equal(landed[0]!.to, a.address);
  // another player's coin, a wrong race, a guest: refused
  r.game.onTx({ address: null, playerId: 'g', room: 'ROOM', seat: -1 }, { t: 'chainTx', kind: 'batch', id: 9, tx: toWire(m2.tx), race: 1 }, (m) => acks.push(m));
  assert.equal((acks.at(-1) as { reason: string }).reason, 'signin-required');
  send('batch', m2.tx, 10, { race: 2 });
  assert.equal((acks.at(-1) as { reason: string }).reason, 'wrong-race');
  r.game.onTx({ address: a.address, playerId: 'p1', room: 'ROOM', seat: 0 }, { t: 'chainTx', kind: 'batch', id: 11, tx: { junk: 1 } as never, race: 1 }, (m) => acks.push(m));
  assert.equal((acks.at(-1) as { reason: string }).reason, 'bad-tx');
  // results: 2 records, 2 moves, both matched with the server's log (applied at or up to 30 ticks after the tag)
  const res = r.game.raceEnded('ROOM', 1, [[201, 0, 0], [235, 0, 2], [300, 1, 1]]);
  const row = res.get(0)!;
  assert.deepEqual([row.tx, row.moves, row.matched], [2, 2, true]);
  assert.equal(BigInt(row.feeSompi) > 0n, true);
  assert.equal(row.avgMs, 1_000);
  assert.equal(res.has(1), false);
  // a late catch-up after the race end is still taken (the log does not change)
  const m3 = signedRecord(r, a, moves(raceId, 0, 2, [[260, 1]]));
  send('batch', m3.tx, 12);
  assert.equal((acks.at(-1) as { ok: boolean }).ok, true);
  assert.equal(countUnmatched([[10, 1]], [[10, 1], [50, 2]]), 1);
});

test('game: the per-coin limit, a lost record rewinds the head, withdraw closes the deposit', async () => {
  const r = rig({ SEAL_RACE_CHAIN_PENDING_PER_COIN: '2' });
  const a = new Tab();
  const { d } = await deposit(r, a);
  const raceId = fromHex(r.game.raceStart('ROOM', 1, [{ seat: 0, address: a.address }], () => 1_000).get(0)!.raceId);
  const acks: ServerMsg[] = [];
  const send = (tx: ReturnType<typeof signedRecord>['tx'], id: number, kind: 'batch' | 'refund' = 'batch') => r.game.onTx({ address: a.address, playerId: 'p', room: 'ROOM', seat: 0 }, { t: 'chainTx', kind, id, tx: toWire(tx), race: 1 }, (m) => acks.push(m));
  const accepted = d.head!;
  send(signedRecord(r, a, moves(raceId, 0, 0, [[10, 0]])).tx, 1);
  send(signedRecord(r, a, moves(raceId, 0, 1, [[11, 0]])).tx, 2);
  send(signedRecord(r, a, moves(raceId, 0, 2, [[12, 0]])).tx, 3);
  assert.deepEqual(acks.map((m) => (m as { ok: boolean }).ok), [true, true, false]);
  assert.equal((acks[2] as { reason: string }).reason, 'rate');
  // the node loses the first record: its child is orphaned, the head goes back to the accepted coin
  await settle();
  const first = [...r.node.mempool.keys()][0]!;
  r.node.drop(first);
  r.now.t += 61_000;
  r.game.tick();
  assert.equal(d.head?.outpoint.txid, accepted.outpoint.txid);
  assert.ok(r.sent.some((s) => s.msg.t === 'chainAck' && !(s.msg as { ok: boolean }).ok));
  // withdraw: closing, then refunded when it lands
  const w = signInput(buildWithdraw({ coin: d.head! }).tx, 0, a.session);
  send(w, 4, 'refund');
  assert.equal(d.status, 'closing');
  await settle();
  r.now.t += 1_000;
  r.node.settle();
  assert.equal(d.status, 'refunded');
  assert.equal(r.game.registry.openOf(a.address), null);
  assert.equal(r.node.utxoSet.size > 0 && [...r.node.utxoSet.values()].some((u) => u.address === a.address), true, 'the rest is at the owner\'s address');
});

test('game: chat on chain: salt, sequence, the dot, read-only without a deposit, the sponsored line limit', async () => {
  const r = rig({ SEAL_RACE_CHAT_ON_CHAIN: '1' });
  const a = new Tab();
  await deposit(r, a);
  const salt = r.game.saltHex('ROOM')!;
  assert.match(salt, /^[0-9a-f]{32}$/);
  assert.equal(r.game.canChat(new Tab().address), false, 'no deposit, read-only');
  assert.equal(r.game.canChat(a.address), true);
  const line: ChatLine = { id: 7, from: 'p1', name: 'A', text: 'gg wp' };
  r.game.stampLine('ROOM', line, a.address);
  assert.equal(line.seq, 1);
  assert.equal(line.chain, 'pending');
  const guest: ChatLine = { id: 8, from: 'g', name: 'G', text: 'hi' };
  r.game.stampLine('ROOM', guest, null);
  assert.equal(guest.chain, 'none');
  const payload = chatPayloadFor(fromHex(salt), a.address, 1, { text: 'gg wp' });
  const acks: ServerMsg[] = [];
  const tx = signedRecord(r, a, payload).tx;
  // the wrong seq, then the right one; the same line twice is refused (recorded once)
  r.game.onTx({ address: a.address, playerId: 'p1', room: 'ROOM', seat: -1 }, { t: 'chainTx', kind: 'chat', id: 1, seq: 2, tx: toWire(tx) }, (m) => acks.push(m));
  r.game.onTx({ address: a.address, playerId: 'p1', room: 'ROOM', seat: -1 }, { t: 'chainTx', kind: 'chat', id: 2, seq: 1, tx: toWire(tx) }, (m) => acks.push(m));
  r.game.onTx({ address: a.address, playerId: 'p1', room: 'ROOM', seat: -1 }, { t: 'chainTx', kind: 'chat', id: 3, seq: 1, tx: toWire(tx) }, (m) => acks.push(m));
  assert.deepEqual(acks.map((m) => (m as { ok: boolean; reason?: string }).reason ?? 'ok'), ['wrong-line', 'ok', 'wrong-line']);
  await settle();
  r.now.t += 1_000;
  r.node.settle();
  const dot = r.sent.find((s) => s.msg.t === 'chainLanded');
  assert.equal(dot?.to, 'room:ROOM', 'the whole room sees the dot fill');
  assert.deepEqual([(dot!.msg as { seq: number }).seq, (dot!.msg as { from: string }).from], [1, 'p1']);
  // the room's copy of the line shows it landed: a player who joins or reloads gets the filled dot in the history
  assert.equal(line.chain, 'landed');
  assert.equal(line.tx, (dot!.msg as { txid: string }).txid);
  assert.equal(guest.chain, 'none');
});

test('game: emotes on chain: seq, pending only with a deposit, recorded once, forged ones refused, the landing to the room', async () => {
  const r = rig({ SEAL_RACE_CHAT_ON_CHAIN: '1' });
  const a = new Tab();
  const b = new Tab();
  await deposit(r, a);
  const salt = fromHex(r.game.saltHex('ROOM')!);
  // A has a deposit: pending; a guest and B (no deposit) emote as before, unrecorded
  assert.deepEqual(r.game.stampEmote('ROOM', a.address, EMOTE_FISH), { seq: 1, chain: 'pending' });
  assert.deepEqual(r.game.stampEmote('ROOM', null, EMOTE_FISH), { seq: 2 });
  assert.deepEqual(r.game.stampEmote('ROOM', b.address, EMOTE_COIN), { seq: 3 });
  assert.deepEqual(r.game.stampEmote('ROOM', a.address, EMOTE_HEART), { seq: 4, chain: 'pending' });
  assert.deepEqual(r.game.stampEmote('OTHER', a.address, EMOTE_COIN), { seq: 1, chain: 'pending' }, 'each room counts its own');
  const acks: ServerMsg[] = [];
  const send = (payload: Uint8Array, id: number, room = 'ROOM', who = a) => {
    const tx = signedRecord(r, a, payload).tx;
    r.game.onTx({ address: who.address, playerId: who === a ? 'pa' : 'pb', room, seat: -1 }, { t: 'chainTx', kind: 'emote', id, tx: toWire(tx) }, (m) => acks.push(m));
    return tx;
  };
  const reasons = () => acks.map((m) => (m as { reason?: string }).reason ?? 'ok');
  send(emotesPayloadFor(salt, [{ seq: 1, emote: EMOTE_COIN }]), 1); // seq 1 was a Fish Snack
  send(emotesPayloadFor(salt, [{ seq: 3, emote: EMOTE_COIN }]), 2); // B's emote
  send(emotesPayloadFor(salt, [{ seq: 2, emote: EMOTE_FISH }]), 3); // the guest's
  send(emotesPayloadFor(salt, [{ seq: 1, emote: EMOTE_FISH }]), 4, 'OTHER'); // another room's tag
  assert.deepEqual(reasons(), ['wrong-emote', 'wrong-emote', 'wrong-emote', 'wrong-emote']);
  // the right one: A's two emotes merged in one record; then the same again is refused (recorded once)
  const tx = send(emotesPayloadFor(salt, [{ seq: 1, emote: EMOTE_FISH }, { seq: 4, emote: EMOTE_HEART }]), 5);
  send(emotesPayloadFor(salt, [{ seq: 4, emote: EMOTE_HEART }]), 6);
  assert.deepEqual(reasons().slice(4), ['ok', 'wrong-emote']);
  assert.equal(r.game.counts.relayed.get('emote'), 1);
  await settle();
  r.now.t += 1_000;
  r.node.settle();
  const tick = r.sent.find((x) => x.msg.t === 'chainLanded');
  assert.equal(tick?.to, 'room:ROOM', 'the whole room sees the emote land');
  assert.deepEqual(tick!.msg, { t: 'chainLanded', txid: txidOf(tx), ms: (tick!.msg as { ms: number }).ms, from: 'pa', emotes: [1, 4] });
  assert.equal((tick!.msg as { seq?: number }).seq, undefined, 'never a chat line\'s seq (an older page would fill a chat dot)');
  // B without a deposit cannot record (none of its emotes is expected, and it has no coin)
  send(emotesPayloadFor(salt, [{ seq: 3, emote: EMOTE_COIN }]), 7, 'ROOM', b);
  assert.equal(reasons().at(-1), 'no-deposit');
  // a sponsored coin never records emotes (the sponsor pays for its race); emotes off chain: nothing stamped
  const off = rig({ SEAL_RACE_CHAT_ON_CHAIN: '1', SEAL_RACE_EMOTES_ON_CHAIN: '0' });
  assert.equal(off.game.stampEmote('ROOM', a.address, EMOTE_FISH), null);
  assert.equal(rig().game.stampEmote('ROOM', a.address, EMOTE_FISH), null, 'chat off chain: emotes too');
  // an expectation lives two minutes
  assert.deepEqual(r.game.stampEmote('ROOM', a.address, EMOTE_COIN), { seq: 5, chain: 'pending' });
  r.now.t += 121_000;
  r.game.tick();
  send(emotesPayloadFor(salt, [{ seq: 5, emote: EMOTE_COIN }]), 8);
  assert.equal(reasons().at(-1), 'wrong-emote');
});

test('game: emote records share the per-coin limit with moves and chat; lost ones are expected again for the resend', async () => {
  const r = rig({ SEAL_RACE_CHAT_ON_CHAIN: '1', SEAL_RACE_CHAIN_PENDING_PER_COIN: '2' });
  const a = new Tab();
  await deposit(r, a);
  const salt = fromHex(r.game.saltHex('ROOM')!);
  const acks: ServerMsg[] = [];
  for (let i = 0; i < 3; i++) r.game.stampEmote('ROOM', a.address, EMOTE_FISH);
  for (let i = 1; i <= 3; i++) {
    const tx = signedRecord(r, a, emotesPayloadFor(salt, [{ seq: i, emote: EMOTE_FISH }])).tx;
    r.game.onTx({ address: a.address, playerId: 'pa', room: 'ROOM', seat: -1 }, { t: 'chainTx', kind: 'emote', id: i, tx: toWire(tx) }, (m) => acks.push(m));
  }
  assert.deepEqual(acks.map((m) => (m as { reason?: string }).reason ?? 'ok'), ['ok', 'ok', 'rate'], 'the coin\'s chain is full: the tab merges the rest');
  // the refused one is still expected (the tab sends it again, merged)
  assert.equal(r.game.emotes!.pending, 1);
  // the first two never land (lost after the relay's minute): they come back for the tab's resend
  await settle();
  r.now.t += 61_000;
  r.game.relay.expire();
  assert.equal(r.game.emotes!.pending, 3, "all three are expected again");
  void DEPOSIT_MIN;
});

// ---------------------------------------------------------------- sweep

test('sweep: expired coins go back to their owner with a keyless refund; live ones are left alone', async () => {
  const r = rig({ SEAL_RACE_CHAIN_SWEEP: '1' });
  const a = new Tab();
  const b = new Tab();
  const { d: da } = await deposit(r, a);
  await deposit(r, b);
  // b's deposit is newer: move a's expiry into the past by advancing the DAA past a's expiry + grace only
  r.node.daa = da.state.expiryDaa + 6_001n;
  r.game.registry.openOf(b.address)!.state.expiryDaa; // b registered at the same DAA: expired too
  const out = await r.game.sweep!.run();
  assert.equal(out.refunded.length, 2);
  await settle();
  r.now.t += 1_000;
  r.node.settle();
  assert.equal(da.status, 'swept');
  const refund = r.node.accepted.get(out.refunded[0]!)!;
  assert.equal(refund.inputs[0]!.sigScript[0], 0x04, 'no signature: the refundExpired entry');
  assert.equal(toHex(refund.outputs[0]!.spk), toHex(p2pkScriptOf(da.state.ownerPk)));
  // not yet expired: nothing
  const r2 = rig({ SEAL_RACE_CHAIN_SWEEP: '1' });
  await deposit(r2, new Tab());
  assert.equal((await r2.game.sweep!.run()).refunded.length, 0);
});

test('deposits: one per browser: a second deposit of the same address registers and becomes active; use, records and withdraw each on its own', async () => {
  const r = rig();
  const a = new Tab();
  const { d: d1 } = await deposit(r, a);
  // the case: browser A's deposit is open, browser B pays another one: it registers (never 409)
  const b = otherBrowser(a);
  const { d: d2 } = await deposit(r, b);
  assert.equal(d2.status, 'live');
  assert.equal(r.game.registry.openAll(a.address).length, 2);
  assert.equal(r.game.registry.openOf(a.address), d2, 'the newest registration is the active one');
  assert.equal(r.game.meExtras(a.address, '1.1.1.1').deposit?.address, d2.scriptAddress);
  assert.deepEqual((await r.game.http('GET', '/play/deposit', a.address, null, 'ip') as { deposits: { address: string }[] }).deposits.map((x) => x.address), [d2.scriptAddress, d1.scriptAddress], 'active first');
  // the gate looks at the active deposit only: B's below the gate closes it even though A's could race
  const head = d2.head!;
  d2.head = { ...head, value: 20_000_000n };
  assert.deepEqual(r.game.gate(a.address), { ok: false, reason: 'top-up' });
  d2.head = head;
  // browser A says it plays with its own deposit (on load): the gate, chat and emotes now look at A's
  const used = await r.game.http('POST', '/play/deposit/use', a.address, { address: d1.scriptAddress }, 'ip') as { address: string };
  assert.equal(used.address, d1.scriptAddress);
  assert.equal(r.game.registry.openOf(a.address), d1);
  await assert.rejects(r.game.http('POST', '/play/deposit/use', a.address, { address: depositAddress(new Tab().state(1_000_000n), NET) }, 'ip'), (e: unknown) => e instanceof DepositError && e.code === 'no-deposit');
  await assert.rejects(r.game.http('POST', '/play/deposit/use', new Tab().address, { address: d1.scriptAddress }, 'ip'), (e: unknown) => e instanceof DepositError && e.code === 'no-deposit', 'never another address\'s deposit');
  // a race gated on A's deposit: B (the same address) records on its own deposit, each coin found by input 0
  const raceId = fromHex(r.game.raceStart('ROOM', 1, [{ seat: 0, address: a.address }], () => 300).get(0)!.raceId);
  const acks: ServerMsg[] = [];
  const send = (tx: ReturnType<typeof recordOn>['tx'], id: number, kind: 'batch' | 'refund' = 'batch') => r.game.onTx({ address: a.address, playerId: 'p', room: 'ROOM', seat: 0 }, { t: 'chainTx', kind, id, tx: toWire(tx), race: 1 }, (m) => acks.push(m));
  const onB = recordOn(d2, b, moves(raceId, 0, 0, [[200, 0]]));
  send(onB.tx, 1);
  assert.equal((acks[0] as { ok: boolean }).ok, true);
  assert.equal(d2.head!.outpoint.txid, onB.txid, 'B\'s deposit moved');
  assert.equal(d1.head!.outpoint.txid, d1.fundingTxid, 'A\'s did not');
  const onA = recordOn(d1, a, moves(raceId, 0, 1, [[230, 0]]));
  send(onA.tx, 2);
  assert.equal((acks[1] as { ok: boolean }).ok, true);
  // B withdraws its deposit; A's stays open and active
  await settle();
  r.now.t += 1_000;
  r.node.settle();
  send(signInput(buildWithdraw({ coin: d2.head! }).tx, 0, b.session), 3, 'refund');
  assert.equal((acks[2] as { ok: boolean }).ok, true);
  await settle();
  r.now.t += 1_000;
  r.node.settle();
  assert.equal(d2.status, 'refunded');
  assert.equal(d1.status, 'live');
  assert.deepEqual(r.game.registry.openAll(a.address), [d1]);
  assert.equal(r.game.registry.openOf(a.address), d1);
});

test('deposits: at most DEPOSITS_OPEN_MAX open per address (checked before the wallet); a sponsored coin only without one open; the active one falls back to the newest', async () => {
  const r = rig();
  const a = new Tab();
  const ds: Deposit[] = [];
  for (let i = 0; i < DEPOSITS_OPEN_MAX; i++) ds.push((await deposit(r, otherBrowser(a))).d);
  await assert.rejects(deposit(r, otherBrowser(a)), (e: unknown) => e instanceof DepositError && e.code === 'deposit-open');
  // a payment already registered is answered again even at the limit (the tab's retry never dead-ends)
  const again = await r.game.registry.register({ address: a.address, txid: ds[0]!.fundingTxid, depositId: toHex(ds[0]!.state.depositId), sessionPk: toHex(ds[0]!.state.sessionKey), expiryDaa: ds[0]!.state.expiryDaa.toString() });
  assert.equal(again, ds[0]);
  assert.equal(r.game.registry.openOf(a.address), ds.at(-1), 'registering it again does not take the gate (the tab that adopts it says use)');
  // the active one closes: the newest open one is active
  r.game.registry.use(a.address, ds[1]!.scriptAddress);
  r.game.registry.closed(ds[1]!, 'refunded', 'ff'.repeat(32));
  assert.equal(r.game.registry.openOf(a.address), ds.at(-1));
  // a sponsored registration is refused while the address has an open deposit
  const sponsor = newSecretKey();
  const t = otherBrowser(a);
  await assert.rejects(r.game.registry.register({ address: a.address, txid: 'ab'.repeat(32), depositId: toHex(t.depositId), sessionPk: toHex(xOnlyPublicKey(t.session)), expiryDaa: (r.node.daa + 50_000n).toString() }, { sponsoredBy: xOnlyPublicKey(sponsor) }), (e: unknown) => e instanceof DepositError && e.code === 'deposit-open');
});

test('deposits: registering is idempotent per payment; a failed one is looked for again (a late payment) without taking the gate from a live one', async () => {
  const r = rig();
  const a = new Tab();
  const { d, txid, state } = await deposit(r, a);
  const input = { address: a.address, txid, depositId: toHex(a.depositId), sessionPk: toHex(xOnlyPublicKey(a.session)), expiryDaa: state.expiryDaa.toString() };
  // the answer was lost: the retry gets the same deposit, no second row
  assert.equal(await r.game.registry.register(input), d);
  assert.equal(r.game.registry.openAll(a.address).length, 1);
  // the same payment claimed by another address: it pays the deposit address of another key, so it is refused and
  // nothing is written (see deposit-squat.test.ts)
  const other = new Tab();
  await assert.rejects(r.game.registry.register({ ...input, address: other.address }), (e: unknown) => e instanceof DepositError && e.code === 'deposit-mismatch');
  assert.equal(r.game.registry.openAll(other.address).length, 0);
  // a payment the node had not seen within the wait: failed; it arrives later; the retry revives it
  const b = otherBrowser(a);
  const late = await deposit(r, b, DEPOSIT_MIN, true);
  r.game.registry.use(a.address, d.scriptAddress);
  r.now.t += 61_000;
  await r.game.registry.refresh(late.d);
  assert.equal(late.d.status, 'failed');
  r.node.fund(depositScript(late.state), DEPOSIT_MIN, late.txid);
  const revived = await r.game.registry.register({ address: a.address, txid: late.txid, depositId: toHex(b.depositId), sessionPk: toHex(xOnlyPublicKey(b.session)), expiryDaa: late.state.expiryDaa.toString() });
  assert.equal(revived.status, 'live');
  assert.equal(revived.id, late.d.id);
  assert.equal(r.game.registry.openOf(a.address), d, 'a revived deposit does not take the gate from the live one');
  // after a restart the row is found in the database too
  const r2 = new ChainGame(chainEnv(), { db: r.store.db, store: r.store, node: r.node, network: NET, clock: () => r.now.t });
  assert.equal((await r2.registry.register(input)).id, d.id);
  // a closed deposit registered again is answered as it is (the tab then forgets it)
  r.game.registry.closed(d, 'refunded', 'ee'.repeat(32));
  assert.equal((await r.game.registry.register(input)).status, 'refunded');
});

test('sweep: a deposit marked failed whose payment arrived late is refunded to its owner after the expiry', async () => {
  const r = rig({ SEAL_RACE_CHAIN_SWEEP: '1' });
  const a = new Tab();
  const late = await deposit(r, a, DEPOSIT_MIN, true);
  r.now.t += 61_000;
  await r.game.registry.refresh(late.d);
  assert.equal(late.d.status, 'failed');
  r.node.fund(depositScript(late.state), DEPOSIT_MIN, late.txid);
  assert.equal((await r.game.sweep!.run()).refunded.length, 0, 'not before the expiry');
  r.node.daa = late.state.expiryDaa + 6_001n;
  const out = await r.game.sweep!.run();
  assert.equal(out.refunded.length, 1);
  await settle();
  r.now.t += 1_000;
  r.node.settle();
  const refund = r.node.accepted.get(out.refunded[0]!)!;
  assert.equal(toHex(refund.outputs[0]!.spk), toHex(p2pkScriptOf(a.pk)));
  assert.equal(r.game.registry.failedRecent().length, 0, 'marked swept');
});

// ---------------------------------------------------------------- sponsor

test('sponsor: funds a 0.5 KAS coin owned by the sponsor; caps per address, IP, day, total, at once; halts on a foreign spend', async () => {
  const key = newSecretKey();
  const r = rig({ SEAL_RACE_SPONSOR_KEY_FILE: '/key', SEAL_RACE_SPONSOR_DAILY: '3', SEAL_RACE_SPONSOR_CONCURRENT: '2', SEAL_RACE_SPONSOR_TOTAL: '4' }, key);
  const sp = r.game.sponsor!;
  r.node.fund(p2pkScriptOf(sp.pk), 100n * 100_000_000n);
  const spare = r.node.fund(p2pkScriptOf(sp.pk), 100_000_000n);
  const fund = async (t: Tab, ip: string) => sp.fund({ address: t.address, ip, sessionPk: toHex(xOnlyPublicKey(t.session)), depositId: toHex(t.depositId) });
  const a = new Tab();
  assert.equal(sp.offer(a.address, '1.1.1.1'), null);
  const d = await fund(a, '1.1.1.1');
  assert.equal(d.sponsored, true);
  assert.equal(toHex(d.state.ownerPk), sp.pkHex, 'every exit pays the sponsor');
  assert.equal(r.node.mempool.size, 1);
  const payment = [...r.node.mempool.values()][0]!.tx;
  assert.equal(payment.outputs[0]!.value, DEPOSIT_MIN);
  assert.ok(d.state.expiryDaa - r.node.daa <= 72_000n, '2 h expiry');
  // caps
  assert.equal(sp.offer(a.address, '9.9.9.9'), 'address');
  assert.equal(sp.offer(new Tab().address, '1.1.1.1'), 'ip');
  await fund(new Tab(), '2.2.2.2');
  assert.equal(sp.offer(new Tab().address, '3.3.3.3'), 'busy', '2 coins in flight');
  // the sponsored coin races once and carries 10 chat lines at most
  assert.ok(r.game.gate(a.address).ok);
  r.game.raceStart('R', 1, [{ seat: 0, address: a.address }], () => 0);
  assert.equal(r.game.gate(a.address).ok, false, 'one race per sponsored coin');
  // a spend the server did not make halts the sponsor for good
  assert.equal(sp.halted, null);
  r.node.utxoSet.delete(`${spare.outpoint.txid}:${spare.outpoint.index}`);
  await sp.reconcile();
  assert.match(sp.halted ?? '', /did not make/);
  assert.equal(sp.offer(new Tab().address, '5.5.5.5'), 'halted');
  assert.equal(r.game.configWire().sponsor, false);
});

// ---------------------------------------------------------------- shop

test('totals: Paid to Kaspa miners counts the fees of relayed transactions that landed, never refused, lost or pending ones; persisted', async () => {
  const r = rig();
  const a = new Tab();
  const { d } = await deposit(r, a);
  const raceId = fromHex(r.game.raceStart('ROOM', 1, [{ seat: 0, address: a.address }], () => 1_000).get(0)!.raceId);
  const acks: ServerMsg[] = [];
  const send = (tx: ChainTx, id: number, kind: 'batch' | 'refund' = 'batch') => r.game.onTx({ address: a.address, playerId: 'p', room: 'ROOM', seat: 0 }, { t: 'chainTx', kind, id, tx: toWire(tx), race: 1 }, (m) => acks.push(m));
  const fee = (tx: ChainTx) => tx.inputs.reduce((x, i) => x + i.amount, 0n) - tx.outputs.reduce((x, o) => x + o.value, 0n);
  const t0 = r.game.totals.snapshot();
  assert.deepEqual([t0.minersSompi, t0.txCount], [0n, 0]);
  const m1 = signedRecord(r, a, moves(raceId, 0, 0, [[10, 0]]));
  send(m1.tx, 1);
  const m2 = signedRecord(r, a, moves(raceId, 0, 1, [[11, 0]]));
  send(m2.tx, 2);
  send(m2.tx, 3, 'batch'); // the same coin again: refused by the checks, never relayed
  await settle();
  r.game.tick();
  assert.equal(new KaspaTotals(r.store.db, () => r.now.t, 0).snapshot().txCount, 0, 'submitted, not landed: nothing counted');
  r.now.t += 1_000;
  r.node.settle();
  r.game.tick(); // flushes to SQLite
  const landed = fee(m1.tx) + fee(m2.tx);
  assert.ok(landed > 0n);
  const fresh = new KaspaTotals(r.store.db, () => r.now.t, 0).snapshot();
  assert.deepEqual([fresh.minersSompi, fresh.txCount], [landed, 2], 'both landed records, read back from the database');
  assert.equal(fresh.since, t0.since, 'the start of counting is kept');
  // a record the node loses never counts
  const m3 = signedRecord(r, a, moves(raceId, 0, 2, [[12, 0]]));
  send(m3.tx, 4);
  await settle();
  r.node.drop(m3.txid);
  r.now.t += 61_000;
  r.game.tick();
  assert.deepEqual([new KaspaTotals(r.store.db, () => r.now.t, 0).snapshot().txCount], [2]);
  // the withdraw that lands does
  const w = signInput(buildWithdraw({ coin: d.head! }).tx, 0, a.session);
  send(w, 5, 'refund');
  await settle();
  r.now.t += 1_000;
  r.node.settle();
  r.game.stop();
  const end = new KaspaTotals(r.store.db, () => r.now.t, 0).snapshot();
  assert.deepEqual([end.minersSompi, end.txCount], [landed + fee(w), 3]);
  assert.deepEqual([end.donatedSompi, end.purchases], [0n, 0], 'no Shop purchase: nothing raised');
});

test('shop: a purchase is claimed by reading the chain (Locker vectors of the Shop build), forged and foreign ones are refused', async () => {
  const manifest = fileURLToPath(new URL('../../../packages/contracts/shop/v1/artifacts/manifest.json', import.meta.url));
  const vectors = JSON.parse(readFileSync(new URL('../../../packages/contracts/shop/v1/artifacts/vectors.json', import.meta.url), 'utf8')) as {
    addresses: { name: string; program: string; state: { shopId: string; ownerPk: string; owned: string }; spk: string }[];
    quotes: { name: string; receipt: string; newOwned: string; price: number; code: number }[];
  };
  const template = LockerTemplate.fromManifest(manifest);
  const buyer = new Tab();
  const buyerPk = () => buyer.pk;
  for (const v of vectors.addresses.filter((x) => x.program === 'locker')) {
    assert.equal(`0000${toHex(template.script(fromHex(v.state.shopId), fromHex(v.state.ownerPk), fromHex(v.state.owned)))}`, v.spk, `locker vector ${v.name}`);
  }
  for (const q of vectors.quotes.filter((x) => x.receipt && x.newOwned)) assert.equal(toHex(encodeShopReceipt({ code: q.code, priceKas: q.price, newOwned: fromHex(q.newOwned) })), q.receipt, `receipt vector ${q.name}`);
  // the Shop genesis (tn10 build, the published genesis catalogue of the vectors) and its lineage id S
  const man = JSON.parse(readFileSync(manifest, 'utf8')) as { shop: { networks: { tn10: { suffix: { hex: string } } } } };
  const sv = vectors.addresses.find((x) => x.program === 'shop.tn10')! as unknown as { state: { adminPk: string; prices: string; bundles: string }; spk: string };
  const shopSpk = shopScript({ version: 1n, adminPk: fromHex(sv.state.adminPk), prices: fromHex(sv.state.prices), bundles: fromHex(sv.state.bundles) }, man.shop.networks.tn10.suffix.hex);
  assert.equal(`0000${toHex(shopSpk)}`, sv.spk, 'the Shop program from its template is the build\'s');
  const gIn = { outpoint: { txid: 'c0'.repeat(32), index: 0 } };
  const S = covenantIdKip20(gIn.outpoint.txid, 0, [{ index: 0, value: 1_000_000_000n, scriptVersion: 0, script: shopSpk }]);
  const genesis = { inputs: [gIn], outputs: [{ value: 1_000_000_000n, spk: shopSpk, covenant: { authorizingInput: 0, covenantId: S } }, { value: 5n, spk: p2pkScriptOf(buyerPk()), covenant: null }] };
  assert.equal(verifyShopGenesis(genesis, S, shopSpk), undefined);
  assert.match(verifyShopGenesis({ ...genesis, outputs: [genesis.outputs[0]!, { ...genesis.outputs[0]!, value: 1n }] }, S, shopSpk) ?? '', /2 outputs/, 'a backdoor second cell');
  assert.match(verifyShopGenesis(genesis, S, p2pkScriptOf(buyerPk())) ?? '', /build/);
  assert.match(verifyShopGenesis({ ...genesis, inputs: [{ outpoint: { txid: 'c1'.repeat(32), index: 0 } }] }, S, shopSpk) ?? '', /recomputed/);
  const K = 'b2'.repeat(32);
  const fund = new Tab();
  const owned = new Uint8Array(32);
  owned[2] = 1;
  const txs = new Map<string, CovTx>();
  const purchase = (txid: string, owner: Uint8Array, over: Partial<CovTx> = {}): CovTx => ({
    txid, accepted: true, acceptingBlueScore: 1_000, inputs: [{ covenantId: S }, { covenantId: null }],
    outputs: [
      { covenantId: S, spk: toHex(fromHex('aa20' + '00'.repeat(32) + '87')), amount: 1_000_000_000n },
      { covenantId: K, spk: toHex(template.script(fromHex(S), owner, owned)), amount: 200_000_000n },
      { covenantId: null, spk: toHex(p2pkScriptOf(fund.pk)), amount: 100n * 100_000_000n },
    ],
    payload: toHex(encodeShopReceipt({ code: 2, priceKas: 100, newOwned: owned })), ...over,
  });
  let blue = 1_005;
  let genesisKnown = false;
  const src: ShopChainSource = {
    tx: async (id) => txs.get(id) ?? null,
    genesisTx: async (id) => (genesisKnown && id === S ? genesis : null),
    virtualBlueScore: async () => blue,
    covenantGenesis: async (id) => (id === K ? { txid: 'c3'.repeat(32), authorizingCovenantId: S } : { txid: 'd4'.repeat(32), authorizingCovenantId: 'ee'.repeat(32) }),
    utxos: async () => [{ outpoint: `${'f5'.repeat(32)}:0`, amount: 1_000_000_000n, covenantId: S }, { outpoint: `${'f6'.repeat(32)}:0`, amount: 1n, covenantId: null }],
    history: async () => [...txs.values()],
  };
  const now = { t: 0 };
  const store = new IdentityStore('');
  const totals = new KaspaTotals(store.db, () => now.t, 0);
  const shop = new ShopChain({ enabled: true, shopId: S, shopAddress: 'kaspatest:x', fundAddress: fund.address, genesisSpk: toHex(shopSpk), lockerCacheMs: 600_000, cellCacheMs: 1_000 }, src, template, store.db, () => now.t, totals);
  txs.set('01'.repeat(32), purchase('01'.repeat(32), buyer.pk));
  await assert.rejects(shop.claim(buyer.address, '01'.repeat(32)), (e: unknown) => e instanceof ShopClaimError && e.code === 'shop-unverified', 'no claim before the S genesis is checked');
  genesisKnown = true;
  assert.deepEqual(await shop.claim(buyer.address, '01'.repeat(32)), { status: 'pending', reason: 'unconfirmed', confirmations: 5 });
  blue = 1_010;
  const ok = await shop.claim(buyer.address, '01'.repeat(32));
  assert.equal(ok.status, 'owned');
  assert.deepEqual(ok.status === 'owned' && ok.items, ['galaxy-body']);
  assert.deepEqual(itemsOfOwned(owned), ['galaxy-body']);
  assert.deepEqual(shop.ownedCached(buyer.address), ['galaxy-body']);
  const refusedWith = async (code: string, f: () => Promise<unknown>) => assert.rejects(f, (e: unknown) => e instanceof ShopClaimError && e.code === code);
  await refusedWith('wrong-owner', () => shop.claim(new Tab().address, '01'.repeat(32)));
  txs.set('02'.repeat(32), purchase('02'.repeat(32), buyer.pk, { inputs: [{ covenantId: 'ee'.repeat(32) }] }));
  await refusedWith('not-a-purchase', () => shop.claim(buyer.address, '02'.repeat(32)));
  const cheap = purchase('03'.repeat(32), buyer.pk);
  cheap.outputs[2] = { ...cheap.outputs[2]!, amount: 99n * 100_000_000n };
  txs.set('03'.repeat(32), cheap);
  await refusedWith('wrong-receiver', () => shop.claim(buyer.address, '03'.repeat(32)));
  const forged = purchase('04'.repeat(32), buyer.pk);
  forged.outputs[1] = { ...forged.outputs[1]!, covenantId: 'ab'.repeat(32) };
  txs.set('04'.repeat(32), forged);
  await refusedWith('forged-locker', () => shop.claim(buyer.address, '04'.repeat(32)));
  // Raised for Kaspa Dollar: only the confirmed, checked purchase counts (once, however often it is claimed); the
  // pending, the foreign, the underpaid and the forged ones never do, and nothing else paid to the fund is read at all
  await shop.claim(buyer.address, '01'.repeat(32));
  const pay = purchase('05'.repeat(32), buyer.pk);
  pay.outputs[2] = { ...pay.outputs[2]!, amount: 120n * 100_000_000n }; // paid a little over the price: the amount paid counts
  txs.set('05'.repeat(32), pay);
  blue = 1_005;
  assert.equal((await shop.claim(buyer.address, '05'.repeat(32))).status, 'pending');
  assert.deepEqual([totals.snapshot().donatedSompi, totals.snapshot().purchases], [100n * 100_000_000n, 1]);
  blue = 1_010;
  assert.equal((await shop.claim(buyer.address, '05'.repeat(32))).status, 'owned');
  assert.deepEqual([totals.snapshot().donatedSompi, totals.snapshot().purchases], [220n * 100_000_000n, 2]);
  txs.delete('05'.repeat(32));
  // plain-payment purchases (the store's confirmed rows) add to it; a txid already counted as a covenant purchase never twice
  store.addPurchase({ txid: '06'.repeat(32), address: buyer.address, itemId: 'beanie-head', sompi: 200n * 100_000_000n, at: 1 });
  store.addPurchase({ txid: '01'.repeat(32), address: new Tab().address, itemId: 'crown-head', sompi: 600n * 100_000_000n, at: 2 });
  assert.deepEqual([totals.snapshot().donatedSompi, totals.snapshot().purchases], [420n * 100_000_000n, 3]);
  // a lost database: the Locker comes back from the address's receipts
  const fresh = new ShopChain({ enabled: true, shopId: S, shopAddress: 'kaspatest:x', fundAddress: fund.address, genesisSpk: toHex(shopSpk), lockerCacheMs: 600_000, cellCacheMs: 1_000 }, src, template, new IdentityStore('').db, () => now.t);
  assert.deepEqual(await fresh.owned(buyer.address), ['galaxy-body']);
  // cells: only lineage S (plain dust to the address is dropped)
  assert.deepEqual((await shop.cells(1)).cells.map((c) => c.outpoint), [`${'f5'.repeat(32)}:0`]);
});

// ---------------------------------------------------------------- rooms with the switches on

function stubIdentity(): Identity {
  return {
    authOf: (t: string) => (t.startsWith('kaspatest:') ? t : null), shown: (a: string) => ({ name: a.slice(-4), kaspaName: null }), badges: () => [],
    unlocked: () => new Set<string>(), raceEnded: () => {},
  } as unknown as Identity;
}

test('rooms: with every switch off nothing changes; wallet required: v3 only, sign-in first, the race gate, chain info on raceLoad, Top up to chat', async () => {
  // off: v2 and today's flow
  const off = new World(testConfig({ joinBurst: 1000, createBurst: 1000 }), () => 1, stubRaces(5_000));
  const c0 = off.client();
  c0.now({ t: 'create', v: PROTOCOL_VERSION, fp: simFingerprint(), name: 'Alice' });
  assert.ok(c0.room, 'a v2 page creates a room as before');
  c0.now({ t: 'create', v: 3, fp: simFingerprint(), name: 'Alice' });
  assert.ok(c0.inbox.some((m) => m.t === 'error' && m.code === 'version'), 'without the chain, v3 is not spoken');

  const r = rig({ SEAL_RACE_WALLET_REQUIRED: '1', SEAL_RACE_CHAT_ON_CHAIN: '1' });
  const w = new World(testConfig({ joinBurst: 1000, createBurst: 1000 }), () => 1, stubRaces(5_000));
  w.manager.identity = stubIdentity();
  w.manager.attachChain(r.game);
  const a = new Tab();
  const b = new Tab();
  await deposit(r, a);
  const ca = w.client('10.0.0.1');
  const cb = w.client('10.0.0.2');
  ca.now({ t: 'create', v: 3, fp: simFingerprint(), name: 'Alice' });
  assert.ok(ca.inbox.some((m) => m.t === 'error' && m.code === 'signin-required'));
  ca.now({ t: 'create', v: 2, fp: simFingerprint(), name: 'Alice' });
  assert.ok(ca.inbox.some((m) => m.t === 'error' && m.code === 'version'), 'wallet required: v3 only');
  ca.now({ t: 'auth', token: a.address });
  cb.now({ t: 'auth', token: b.address });
  ca.now({ t: 'create', v: 3, fp: simFingerprint(), name: 'Alice' });
  assert.ok(ca.room);
  assert.match(ca.room!.chainSalt ?? '', /^[0-9a-f]{32}$/);
  cb.now({ t: 'join', v: 3, fp: simFingerprint(), room: ca.room!.code, name: 'Bobby' });
  // B has no deposit: chat is read-only
  cb.now({ t: 'chat', text: 'hello' });
  assert.ok(cb.inbox.some((m) => m.t === 'chatRefused' && m.reason === 'top-up'));
  ca.now({ t: 'chat', text: 'hello' });
  const line = ca.inbox.find((m) => m.t === 'chatMsg' && m.line.text === 'hello');
  assert.ok(line && line.t === 'chatMsg' && line.line.seq === 1 && line.line.chain === 'pending');
  // the race: B sits out (no deposit), A races with the chain info
  ca.autopilot = false;
  cb.autopilot = false;
  ca.now({ t: 'ready', ready: true });
  cb.now({ t: 'ready', ready: true });
  ca.now({ t: 'start' });
  const load = ca.inbox.find((m) => m.t === 'raceLoad');
  assert.ok(load && load.t === 'raceLoad' && load.race.chain && load.race.chain.cadenceMs === 0 && !load.race.chain.paused);
  assert.ok(cb.inbox.some((m) => m.t === 'sitOut' && m.reason === 'no-deposit'));
  assert.equal(load.race.humans.length, 1);
  // a move record over the socket is checked and relayed
  const raceId = fromHex(load.race.chain!.raceId);
  const rec = signedRecord(r, a, moves(raceId, load.race.you, 0, [[5, 0]]));
  ca.now({ t: 'chainTx', kind: 'batch', id: 1, race: load.race.id, tx: toWire(rec.tx) });
  const ack = ca.inbox.find((m) => m.t === 'chainAck');
  assert.ok(ack && ack.t === 'chainAck' && ack.ok && ack.txid === txidOf(rec.tx));
  w.run(8_000, 20);
  const end = ca.inbox.find((m) => m.t === 'raceEnd');
  assert.ok(end && end.t === 'raceEnd');
  assert.equal(end.results.rows.find((x) => x.seat === load.race.you)?.chain?.tx, 1);
  // the deposit message reached A's socket when its head moved
  assert.ok(ca.inbox.some((m) => m.t === 'deposit'));
  void MIN_KEEP;
});

test('rooms: emotes on chain: seq and pending to everyone, unrecorded without a deposit, the flood guard caps the records', async () => {
  const r = rig({ SEAL_RACE_CHAT_ON_CHAIN: '1' });
  const w = new World(testConfig({ joinBurst: 1000, createBurst: 1000 }), () => 1, stubRaces(5_000));
  w.manager.identity = stubIdentity();
  w.manager.attachChain(r.game);
  const a = new Tab();
  const b = new Tab();
  await deposit(r, a);
  const ca = w.client('10.0.0.1');
  const cb = w.client('10.0.0.2');
  ca.now({ t: 'auth', token: a.address });
  cb.now({ t: 'auth', token: b.address });
  ca.now({ t: 'create', v: 3, fp: simFingerprint(), name: 'Alice' });
  cb.now({ t: 'join', v: 3, fp: simFingerprint(), room: ca.room!.code, name: 'Bobby' });
  ca.now({ t: 'emote', e: EMOTE_FISH });
  cb.now({ t: 'emote', e: EMOTE_COIN });
  ca.now({ t: 'love' });
  const got = cb.inbox.filter((m) => m.t === 'emote' || m.t === 'love');
  assert.deepEqual(got.map((m) => [m.t, (m as { seq?: number }).seq, (m as { chain?: string }).chain ?? 'none']), [['emote', 1, 'pending'], ['emote', 2, 'none'], ['love', 3, 'pending']]);
  // a record of A's emotes over the socket: relayed; its landing reaches B
  const salt = fromHex(ca.room!.chainSalt!);
  const rec = signedRecord(r, a, emotesPayloadFor(salt, [{ seq: 1, emote: EMOTE_FISH }, { seq: 3, emote: EMOTE_HEART }]));
  ca.now({ t: 'chainTx', kind: 'emote', id: 9, tx: toWire(rec.tx) });
  const ack = ca.inbox.find((m) => m.t === 'chainAck');
  assert.ok(ack && ack.t === 'chainAck' && ack.ok, JSON.stringify(ack));
  await settle();
  r.now.t += 1_000;
  r.node.settle();
  w.run(50);
  const landed = cb.inbox.find((m) => m.t === 'chainLanded');
  assert.ok(landed && landed.t === 'chainLanded' && landed.from === ca.me!.id && landed.emotes?.join() === '1,3');
  // a flood: only the burst goes out, and only those are expected on chain (the guard caps the transactions too)
  const before = r.game.emotes!.pending;
  for (let i = 0; i < 20; i++) ca.now({ t: 'emote', e: EMOTE_COIN });
  const out = ca.inbox.filter((m) => m.t === 'emote' && m.e === EMOTE_COIN && m.from === ca.me!.id).length;
  assert.ok(out <= EMOTE_FLOOD_BURST, `${out} relayed`);
  assert.equal(r.game.emotes!.pending - before, out);
});

test('rooms: Race on Kaspa on: a racer whose deposit was withdrawn sits the race out, the others race; a private room nobody can race in does not start', async () => {
  const r = rig({ SEAL_RACE_CHAT_ON_CHAIN: '1' });
  const w = new World(testConfig({ joinBurst: 1000, createBurst: 1000 }), () => 1, stubRaces(5_000));
  w.manager.identity = stubIdentity();
  w.manager.attachChain(r.game);
  const a = new Tab();
  const b = new Tab();
  const { d: da } = await deposit(r, a);
  await deposit(r, b);
  const ca = w.client('10.0.0.1');
  const cb = w.client('10.0.0.2');
  ca.now({ t: 'auth', token: a.address });
  cb.now({ t: 'auth', token: b.address });
  ca.now({ t: 'create', v: 3, fp: simFingerprint(), name: 'Alice' });
  cb.now({ t: 'join', v: 3, fp: simFingerprint(), room: ca.room!.code, name: 'Bobby' });
  ca.autopilot = false;
  cb.autopilot = false;
  // B (not the host) withdraws after a race: closing at once, no seat in the next one
  r.game.onTx({ address: b.address, playerId: 'p', room: ca.room!.code, seat: 0 }, { t: 'chainTx', kind: 'refund', id: 1, tx: toWire(signInput(buildWithdraw({ coin: r.game.registry.openOf(b.address)!.head! }).tx, 0, b.session)), race: 0 }, () => {});
  assert.notEqual(r.game.registry.gate(b.address).ok, true, 'a withdrawn deposit never passes the gate');
  ca.now({ t: 'ready', ready: true });
  cb.now({ t: 'ready', ready: true });
  ca.now({ t: 'start' });
  const load = ca.inbox.find((m) => m.t === 'raceLoad');
  assert.ok(load && load.t === 'raceLoad' && load.race.humans.length === 1, 'A races alone');
  assert.ok(cb.inbox.some((m) => m.t === 'sitOut' && m.reason === 'no-deposit'), 'B sits out');
  assert.ok(!cb.inbox.some((m) => m.t === 'raceLoad'), 'B is not loaded into the race');
  w.run(8_000, 20);
  // then A withdraws too: the host's Start does not race anyone
  r.game.onTx({ address: a.address, playerId: 'p', room: ca.room!.code, seat: 0 }, { t: 'chainTx', kind: 'refund', id: 2, tx: toWire(signInput(buildWithdraw({ coin: da.head! }).tx, 0, a.session)), race: 1 }, () => {});
  const loads = () => ca.inbox.filter((m) => m.t === 'raceLoad').length;
  const before = loads();
  ca.now({ t: 'ready', ready: true });
  cb.now({ t: 'ready', ready: true });
  ca.now({ t: 'start' });
  assert.equal(loads(), before, 'no race loads');
  assert.ok(ca.inbox.some((m) => m.t === 'sitOut' && m.reason === 'no-deposit'), 'the host is told why');
});
