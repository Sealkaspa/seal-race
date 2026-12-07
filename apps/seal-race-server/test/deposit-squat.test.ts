/**
 * A deposit's funding txid can only be registered by the owner whose key the deposit address comes from: nobody can
 * take a player's payment by posting its txid first (seen in the mempool) under their own address. The registration
 * is checked before anything is written; rows are keyed on (funding_txid, script_address); an older table keyed on
 * funding_txid alone is migrated with every row kept. FakeNode only; fresh random test keys.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEPOSIT_MIN, DEPOSITS_OPEN_MAX, depositAddress, depositScript, newSecretKey, p2pkAddress, p2pkScriptOf, randomBytes16, toHex, xOnlyPublicKey } from '@kasseal/seal-race-net/chain';
import type { DepositState } from '@kasseal/seal-race-net/chain';
import { loadChainConfig } from '../src/identity/chain/config.ts';
import { DepositError, UNVERIFIED_PENDING_MAX } from '../src/identity/chain/deposits.ts';
import { FakeNode } from '../src/identity/chain/fakeNode.ts';
import { ChainGame } from '../src/identity/chain/game.ts';
import { IdentityStore } from '../src/identity/store.ts';

const NET = 'testnet-10';
const IP = '1.1.1.1';

class Tab {
  readonly secret = newSecretKey();
  readonly pk = xOnlyPublicKey(this.secret);
  readonly address = p2pkAddress(this.pk, NET);
  readonly session = newSecretKey();
  readonly depositId = randomBytes16();
  state(expiryDaa: bigint): DepositState {
    return { sessionKey: xOnlyPublicKey(this.session), ownerPk: this.pk, depositId: this.depositId, expiryDaa };
  }
  body(s: DepositState): { depositId: string; sessionPk: string; expiryDaa: string } {
    return { depositId: toHex(this.depositId), sessionPk: toHex(xOnlyPublicKey(this.session)), expiryDaa: s.expiryDaa.toString() };
  }
}

type Row = Record<string, unknown>;
const randomTxid = () => toHex(randomBytes16()) + toHex(randomBytes16());

function rig(o: { store?: IdentityStore; lookup?: boolean; now?: { t: number }; node?: FakeNode } = {}) {
  const now = o.now ?? { t: 1_000_000 };
  const node = o.node ?? new FakeNode({ clock: () => now.t, acceptMs: 1_000 });
  const store = o.store ?? new IdentityStore('');
  const game = new ChainGame(loadChainConfig({ SEAL_RACE_ON_CHAIN: '1', SEAL_RACE_CHAIN_SWEEP: '1' }, true), {
    db: store.db, store, node, network: NET, clock: () => now.t, verifyRetryMs: 0, ...(o.lookup === false ? {} : { fundingLookup: (t: string) => node.txOutputs(t) }),
  });
  const rows = (txid: string) => store.db.prepare('SELECT * FROM deposits WHERE funding_txid = ? ORDER BY id').all(txid) as Row[];
  return { now, node, store, game, rows };
}

/** The victim pays a deposit: the funding output is at the victim's deposit address (seen by the node). */
function pay(r: ReturnType<typeof rig>, tab: Tab, value = DEPOSIT_MIN) {
  const state = tab.state(r.node.daa + 864_000n);
  const txid = randomTxid();
  r.node.fund(depositScript(state), value, txid);
  r.node.fund(p2pkScriptOf(tab.pk), 30_000_000n, txid, 1); // the wallet's change
  return { state, txid, input: { address: tab.address, txid, ...tab.body(state) } };
}

/** An attacker posts the victim's txid with their own (valid) deposit parameters. */
function squatInput(r: ReturnType<typeof rig>, attacker: Tab, txid: string) {
  return { address: attacker.address, txid, ...attacker.body(attacker.state(r.node.daa + 864_000n)) };
}

/** A row as the old server wrote it: the victim's txid under the attacker's deposit address, failed, never a coin. */
function plantBadRow(r: ReturnType<typeof rig>, attacker: Tab, txid: string): void {
  const st = attacker.state(r.node.daa + 864_000n);
  r.store.db.prepare(`INSERT INTO deposits (address, owner_pk, session_pk, deposit_id, expiry_daa, script_address, funding_txid, sponsored, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'failed', ?)`).run(attacker.address, toHex(attacker.pk), toHex(xOnlyPublicKey(attacker.session)), toHex(attacker.depositId), st.expiryDaa.toString(), depositAddress(st, NET), txid, r.now.t);
}

test('squat: a txid posted under another key is refused before anything is written; the true owner registers it afterwards', async () => {
  const r = rig();
  const victim = new Tab();
  const attacker = new Tab();
  const p = pay(r, victim);
  await assert.rejects(r.game.registry.register(squatInput(r, attacker, p.txid)), (e: unknown) => e instanceof DepositError && e.code === 'deposit-mismatch' && e.status === 422);
  assert.equal(r.rows(p.txid).length, 0, 'no row');
  assert.equal(r.game.registry.openOf(attacker.address), null, 'nothing held in memory either');
  assert.deepEqual(r.game.registry.unverifiedCount, { pending: 0, failed: 0 });
  // through HTTP too
  await assert.rejects(r.game.http('POST', '/play/deposit', attacker.address, { txid: p.txid, ...attacker.body(attacker.state(r.node.daa + 864_000n)) }, IP), (e: unknown) => e instanceof DepositError && e.code === 'deposit-mismatch');
  assert.equal(r.rows(p.txid).length, 0);
  // the victim registers normally: live, the race gate open, the deposit theirs to withdraw or reclaim
  const d = await r.game.registry.register(p.input);
  assert.equal(d.status, 'live');
  assert.ok(d.id > 0);
  assert.equal(r.rows(p.txid).length, 1);
  assert.equal(String(r.rows(p.txid)[0]!['address']), victim.address);
  assert.ok(r.game.gate(victim.address).ok);
  r.node.fund(p2pkScriptOf(victim.pk), 200_000_000n);
  assert.equal((await r.game.ownerRefund(victim.address, d.scriptAddress)).reclaims.length, 1);
  // and the attacker still cannot take it afterwards
  await assert.rejects(r.game.registry.register(squatInput(r, attacker, p.txid)), (e: unknown) => e instanceof DepositError && e.code === 'deposit-mismatch');
});

test('squat: a txid nobody can see yet is held in memory only, never blocks its owner, and fails without a trace', async () => {
  const r = rig();
  const victim = new Tab();
  const attacker = new Tab();
  const state = victim.state(r.node.daa + 864_000n);
  const txid = randomTxid();
  // the attacker is quicker than the node: the txid is not visible anywhere yet
  const claim = await r.game.registry.register(squatInput(r, attacker, txid));
  assert.equal(claim.status, 'pending');
  assert.ok(claim.id < 0, 'an unverified claim: no row');
  assert.equal(r.rows(txid).length, 0);
  // the victim's own registration of the same txid, also before the node sees it: its own claim, not refused
  const mine = await r.game.registry.register({ address: victim.address, txid, ...victim.body(state) });
  assert.equal(mine.status, 'pending');
  assert.notEqual(mine, claim);
  // the payment lands at the victim's deposit address: the victim's claim becomes a row, the attacker's never does
  r.node.fund(depositScript(state), DEPOSIT_MIN, txid);
  await r.game.registry.refresh(mine);
  await r.game.registry.refresh(claim);
  assert.equal(mine.status, 'live');
  assert.ok(mine.id > 0);
  assert.equal(r.rows(txid).length, 1);
  assert.equal(String(r.rows(txid)[0]!['address']), victim.address);
  r.now.t += 61_000;
  await r.game.registry.refresh(claim);
  assert.equal(claim.status, 'failed');
  assert.equal(r.rows(txid).length, 1, 'the attacker\'s claim failed without writing anything');
  assert.equal(r.game.registry.openOf(attacker.address), null);
  // the same flow without any whole-transaction lookup (the node only): still nothing blocks the owner
  const r2 = rig({ lookup: false });
  const p2 = pay(r2, victim);
  const c2 = await r2.game.registry.register(squatInput(r2, attacker, p2.txid));
  assert.ok(c2.id < 0);
  assert.equal((await r2.game.registry.register(p2.input)).status, 'live');
  assert.equal(r2.rows(p2.txid).length, 1);
});

test('squat: a bad row from before the fix (the victim\'s txid under another address, failed) does not block the owner and goes away', async () => {
  const r = rig();
  const victim = new Tab();
  const attacker = new Tab();
  const p = pay(r, victim);
  plantBadRow(r, attacker, p.txid);
  assert.equal(r.rows(p.txid).length, 1);
  const d = await r.game.registry.register(p.input);
  assert.equal(d.status, 'live');
  assert.ok(r.game.gate(victim.address).ok);
  const rows = r.rows(p.txid);
  assert.equal(rows.length, 1, 'the bad row was removed once the transaction was seen paying the owner\'s address');
  assert.equal(String(rows[0]!['address']), victim.address);
  // the owner's retry is the same deposit
  assert.equal(await r.game.registry.register(p.input), d);
});

test('squat: /play/deposit/find recovers a deposit whose txid another address had claimed', async () => {
  for (const lookup of [true, false]) {
    const r = rig({ lookup });
    const victim = new Tab();
    const attacker = new Tab();
    const p = pay(r, victim);
    plantBadRow(r, attacker, p.txid);
    // the squat attempt now leaves nothing either
    await r.game.registry.register(squatInput(r, attacker, p.txid)).catch(() => null);
    const f = (await r.game.http('POST', '/play/deposit/find', victim.address, victim.body(p.state), IP)) as { found: boolean; txid: string; deposit: { state: string } };
    assert.equal(f.found, true, `lookup ${lookup}`);
    assert.equal(f.txid, p.txid);
    assert.equal(f.deposit.state, 'live');
    assert.ok(r.game.gate(victim.address).ok);
    // the sweep knows it: refunded to the owner at its expiry
    r.node.daa = p.state.expiryDaa + 6_001n;
    const out = await r.game.sweep!.run();
    assert.equal(out.refunded.length, 1);
  }
});

test('squat: a restart keeps the verified deposit and forgets unverified claims', async () => {
  const r = rig();
  const victim = new Tab();
  const p = pay(r, victim);
  const d = await r.game.registry.register(p.input);
  const unseen = new Tab();
  await r.game.registry.register({ address: unseen.address, txid: randomTxid(), ...unseen.body(unseen.state(r.node.daa + 864_000n)) });
  const r2 = rig({ store: r.store, node: r.node, now: r.now });
  assert.equal(r2.game.registry.openOf(victim.address)?.id, d.id);
  assert.equal(r2.game.registry.openOf(unseen.address), null);
});

test('squat: unverified claims are capped over every address; a verified registration never is', async () => {
  const r = rig({ lookup: false });
  let made = 0;
  while (made < UNVERIFIED_PENDING_MAX) {
    const owner = new Tab();
    for (let i = 0; i < DEPOSITS_OPEN_MAX && made < UNVERIFIED_PENDING_MAX; i++, made++) {
      const t = Object.assign(Object.create(Tab.prototype) as Tab, owner, { session: newSecretKey(), depositId: randomBytes16() });
      await r.game.registry.register({ address: owner.address, txid: randomTxid(), ...t.body(t.state(r.node.daa + 864_000n)) });
    }
  }
  assert.equal(r.game.registry.unverifiedCount.pending, UNVERIFIED_PENDING_MAX);
  const late = new Tab();
  await assert.rejects(r.game.registry.register({ address: late.address, txid: randomTxid(), ...late.body(late.state(r.node.daa + 864_000n)) }), (e: unknown) => e instanceof DepositError && e.code === 'busy' && e.status === 503);
  const p = pay(r, new Tab());
  assert.equal((await r.game.registry.register(p.input)).status, 'live', 'a payment the node sees is registered at once');
  // the claims fail after the wait and stop counting
  r.now.t += 61_000;
  for (const d of r.game.registry.open()) if (d.id < 0) await r.game.registry.refresh(d);
  assert.equal(r.game.registry.unverifiedCount.pending, 0);
});

// ---------------------------------------------------------------- migration

/** The deposits table exactly as older servers created it: funding_txid UNIQUE, `coin` added later. */
const LEGACY_SCHEMA = `
CREATE TABLE IF NOT EXISTS deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  address TEXT NOT NULL, owner_pk TEXT NOT NULL, session_pk TEXT NOT NULL, deposit_id TEXT NOT NULL, expiry_daa TEXT NOT NULL,
  script_address TEXT NOT NULL UNIQUE, funding_txid TEXT NOT NULL UNIQUE, sponsored INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL, created_at INTEGER NOT NULL, closed_txid TEXT, chat_lines INTEGER NOT NULL DEFAULT 0, races INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS deposits_address ON deposits (address, state);
CREATE INDEX IF NOT EXISTS deposits_state ON deposits (state);
CREATE TABLE IF NOT EXISTS race_chain (
  race_id TEXT NOT NULL, seat INTEGER NOT NULL, address TEXT NOT NULL, records INTEGER NOT NULL, moves INTEGER NOT NULL,
  fee_sompi TEXT NOT NULL, landed_avg_ms INTEGER NOT NULL, matched INTEGER NOT NULL, sponsored INTEGER NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (race_id, seat)
);
ALTER TABLE deposits ADD COLUMN coin TEXT;
`;

test('migration: a database with the old schema is re-keyed with every row, id, coin and the id sequence kept', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seal-race-mig-'));
  try {
    const now = { t: 1_000_000 };
    const node = new FakeNode({ clock: () => now.t, acceptMs: 1_000 });
    // a file database built like an older one: the identity tables, then the old deposits table
    const old = new IdentityStore(join(dir, 'data'));
    old.db.exec(LEGACY_SCHEMA);
    const owner = new Tab();
    const ownerState = owner.state(node.daa + 864_000n);
    const ownerTxid = randomTxid();
    node.fund(depositScript(ownerState), 3n * DEPOSIT_MIN, ownerTxid);
    const ins = old.db.prepare(`INSERT INTO deposits (id, address, owner_pk, session_pk, deposit_id, expiry_daa, script_address, funding_txid, sponsored, state, created_at, closed_txid, chat_lines, races, coin)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, ?)`);
    // the one live deposit (the owner's), a refunded one, and a squat: the owner's txid... cannot be (UNIQUE), so a
    // second victim's txid under an attacker's address, failed
    ins.run(7, owner.address, toHex(owner.pk), toHex(xOnlyPublicKey(owner.session)), toHex(owner.depositId), ownerState.expiryDaa.toString(), depositAddress(ownerState, NET), ownerTxid, 'live', now.t, 3, 5, `${ownerTxid}:0`);
    const gone = new Tab();
    const goneState = gone.state(node.daa + 864_000n);
    ins.run(8, gone.address, toHex(gone.pk), toHex(xOnlyPublicKey(gone.session)), toHex(gone.depositId), goneState.expiryDaa.toString(), depositAddress(goneState, NET), randomTxid(), 'refunded', now.t, 0, 1, null);
    const victim = new Tab();
    const attacker = new Tab();
    const victimState = victim.state(node.daa + 864_000n);
    const victimTxid = randomTxid();
    node.fund(depositScript(victimState), DEPOSIT_MIN, victimTxid);
    const atkState = attacker.state(node.daa + 864_000n);
    ins.run(9, attacker.address, toHex(attacker.pk), toHex(xOnlyPublicKey(attacker.session)), toHex(attacker.depositId), atkState.expiryDaa.toString(), depositAddress(atkState, NET), victimTxid, 'failed', now.t, 0, 0, null);
    old.db.prepare(`UPDATE sqlite_sequence SET seq = 12 WHERE name = 'deposits'`).run(); // rows 10..12 once existed
    // the old server: the victim is locked out
    assert.throws(() => old.db.prepare(`INSERT INTO deposits (address, owner_pk, session_pk, deposit_id, expiry_daa, script_address, funding_txid, state, created_at) VALUES ('a', 'b', 'c', 'd', '1', 'x', ?, 'pending', 1)`).run(victimTxid), /UNIQUE/);
    old.close();

    // the new server opens the same file
    const store = new IdentityStore(join(dir, 'data'));
    const r = rig({ store, node, now });
    assert.deepEqual(r.game.registry.migrated, { rows: 3 });
    const all = store.db.prepare('SELECT * FROM deposits ORDER BY id').all() as Row[];
    assert.deepEqual(all.map((x) => [Number(x['id']), String(x['state'])]), [[7, 'live'], [8, 'refunded'], [9, 'failed']]);
    assert.equal(String(all[0]!['coin']), `${ownerTxid}:0`);
    assert.deepEqual([Number(all[0]!['chat_lines']), Number(all[0]!['races'])], [3, 5]);
    // the unique keys are now (funding_txid, script_address) and script_address; no index on funding_txid alone
    const uniques = (store.db.prepare(`PRAGMA index_list('deposits')`).all() as Row[]).filter((x) => Number(x['unique']) === 1)
      .map((x) => (store.db.prepare(`PRAGMA index_info('${String(x['name'])}')`).all() as Row[]).map((c) => String(c['name'])).join(',')).sort();
    assert.deepEqual(uniques, ['funding_txid,script_address', 'script_address']);
    assert.ok((store.db.prepare(`PRAGMA index_list('deposits')`).all() as Row[]).some((x) => String(x['name']) === 'deposits_address'));
    assert.equal(Number((store.db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'deposits'`).get() as Row)['seq']), 12, 'the id sequence carries on');
    assert.equal((store.db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'deposits_rekey'`).get() as Row)['n'], 0);
    // the owner's live deposit is back in play after the restart, with its coin from the node
    const d = r.game.registry.openOf(owner.address)!;
    assert.equal(d.id, 7);
    await r.game.registry.refresh(d);
    assert.equal(d.value, 3n * DEPOSIT_MIN);
    assert.ok(r.game.gate(owner.address).ok);
    // the locked-out victim registers now; the next deposit gets id 13
    const vd = await r.game.registry.register({ address: victim.address, txid: victimTxid, ...victim.body(victimState) });
    assert.equal(vd.status, 'live');
    assert.equal(vd.id, 13);
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM deposits WHERE id = 9').get() as Row)['n'], 0, 'the squat row went once the payment was seen at the victim\'s address');
    store.close();

    // opened again: nothing to migrate, nothing lost
    const store2 = new IdentityStore(join(dir, 'data'));
    const r2 = rig({ store: store2, node, now });
    assert.equal(r2.game.registry.migrated, null);
    assert.deepEqual((store2.db.prepare('SELECT id FROM deposits ORDER BY id').all() as Row[]).map((x) => Number(x['id'])), [7, 8, 13]);
    store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migration: the one-time clean-up removes failed rows whose transaction pays another address, once', async () => {
  const store = new IdentityStore('');
  store.db.exec(LEGACY_SCHEMA);
  const r = rig({ store });
  const victim = new Tab();
  const attacker = new Tab();
  const p = pay(r, victim);
  plantBadRow(r, attacker, p.txid);
  // a failed row of an honest late payment (its transaction unknown): kept for the sweep
  const late = new Tab();
  const lateState = late.state(r.node.daa + 864_000n);
  const lateTxid = randomTxid();
  r.store.db.prepare(`INSERT INTO deposits (address, owner_pk, session_pk, deposit_id, expiry_daa, script_address, funding_txid, sponsored, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'failed', ?)`)
    .run(late.address, toHex(late.pk), toHex(xOnlyPublicKey(late.session)), toHex(late.depositId), lateState.expiryDaa.toString(), depositAddress(lateState, NET), lateTxid, r.now.t);
  const first = await r.game.registry.cleanupMismatched();
  assert.deepEqual(first, { checked: 1, removed: 1, done: false }, 'the unknown one keeps it from being marked done');
  assert.equal(r.rows(p.txid).length, 0);
  assert.equal(r.rows(lateTxid).length, 1);
  r.node.fund(depositScript(lateState), DEPOSIT_MIN, lateTxid);
  const second = await r.game.registry.cleanupMismatched();
  assert.deepEqual(second, { checked: 1, removed: 0, done: true });
  assert.equal(r.rows(lateTxid).length, 1, 'its transaction pays its own address: kept');
  assert.deepEqual(await r.game.registry.cleanupMismatched(), { checked: 0, removed: 0, done: true }, 'once');
  // without a lookup nothing is touched
  const r2 = rig({ lookup: false });
  plantBadRow(r2, attacker, p.txid);
  assert.deepEqual(await r2.game.registry.cleanupMismatched(), { checked: 0, removed: 0, done: false });
  assert.equal(r2.rows(p.txid).length, 1);
});
