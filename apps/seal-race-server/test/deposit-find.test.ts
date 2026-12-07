/**
 * A deposit the tab paid without learning the txid (the wallet failed or answered nothing usable after sending):
 * `POST /play/deposit/find` looks at the deposit's address on the node and registers what it finds, so the player can
 * race, Withdraw, or get the 24 h refund like any other deposit. FakeNode only; fresh random test keys.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEPOSIT_MIN, DEPOSITS_OPEN_MAX, depositScript, newSecretKey, p2pkAddress, randomBytes16, toHex, xOnlyPublicKey } from '@kasseal/seal-race-net/chain';
import type { DepositState } from '@kasseal/seal-race-net/chain';
import { loadChainConfig } from '../src/identity/chain/config.ts';
import { FakeNode } from '../src/identity/chain/fakeNode.ts';
import { ChainGame } from '../src/identity/chain/game.ts';
import { IdentityStore } from '../src/identity/store.ts';

const NET = 'testnet-10';
const IP = '1.1.1.1';

class Tab {
  readonly pk: Uint8Array;
  readonly address: string;
  readonly session = newSecretKey();
  readonly depositId = randomBytes16();
  constructor(pk?: Uint8Array) {
    this.pk = pk ?? xOnlyPublicKey(newSecretKey());
    this.address = p2pkAddress(this.pk, NET);
  }
  state(expiryDaa: bigint): DepositState {
    return { sessionKey: xOnlyPublicKey(this.session), ownerPk: this.pk, depositId: this.depositId, expiryDaa };
  }
  body(s: DepositState): { depositId: string; sessionPk: string; expiryDaa: string } {
    return { depositId: toHex(this.depositId), sessionPk: toHex(xOnlyPublicKey(this.session)), expiryDaa: s.expiryDaa.toString() };
  }
}

function rig() {
  const now = { t: 1_000_000 };
  const node = new FakeNode({ clock: () => now.t, acceptMs: 1_000 });
  const store = new IdentityStore('');
  const game = new ChainGame(loadChainConfig({ SEAL_RACE_ON_CHAIN: '1', SEAL_RACE_CHAIN_SWEEP: '1' }, true), { db: store.db, store, node, network: NET, clock: () => now.t, fundingLookup: (t) => node.txOutputs(t), verifyRetryMs: 0 });
  return { now, node, store, game };
}

test('find: nothing at the address = found: false, nothing registered; a payment there is registered under its own txid', async () => {
  const r = rig();
  const a = new Tab();
  const st = a.state(r.node.daa + 864_000n);
  assert.deepEqual(await r.game.http('POST', '/play/deposit/find', a.address, a.body(st), IP), { found: false });
  assert.equal(r.game.registry.openOf(a.address), null);
  const txid = 'ab'.repeat(32);
  r.node.fund(depositScript(st), 2n * DEPOSIT_MIN, txid);
  const f = (await r.game.http('POST', '/play/deposit/find', a.address, a.body(st), IP)) as { found: boolean; deposit: { state: string; valueSompi: string } };
  assert.equal(f.found, true);
  assert.equal(f.deposit.state, 'live');
  assert.equal(f.deposit.valueSompi, (2n * DEPOSIT_MIN).toString());
  const d = r.game.registry.openOf(a.address)!;
  assert.equal(d.fundingTxid, txid);
  assert.ok(r.game.gate(a.address).ok, 'it races like any deposit');
  // the tab asks again (a retry): the same deposit, not a second one
  assert.equal(((await r.game.http('POST', '/play/deposit/find', a.address, a.body(st), IP)) as { found: boolean }).found, true);
  assert.equal(r.game.registry.openAll(a.address).length, 1);
});

test('find: another address cannot take the deposit (the owner key is the signed-in address\'s)', async () => {
  const r = rig();
  const a = new Tab();
  const st = a.state(r.node.daa + 864_000n);
  r.node.fund(depositScript(st), DEPOSIT_MIN, 'ef'.repeat(32));
  const b = new Tab();
  assert.deepEqual(await r.game.http('POST', '/play/deposit/find', b.address, a.body(st), IP), { found: false });
  assert.equal(r.game.registry.openOf(b.address), null);
});

test('find: registered even when the address already has the most open deposits (the KAS is already at the contract)', async () => {
  const r = rig();
  const a = new Tab();
  for (let i = 0; i < DEPOSITS_OPEN_MAX; i++) {
    const t = new Tab(a.pk);
    const st = t.state(r.node.daa + 864_000n);
    const txid = toHex(randomBytes16()) + toHex(randomBytes16());
    r.node.fund(depositScript(st), DEPOSIT_MIN, txid);
    await r.game.registry.register({ address: a.address, txid, ...t.body(st) });
  }
  const lost = new Tab(a.pk);
  const st = lost.state(r.node.daa + 864_000n);
  r.node.fund(depositScript(st), DEPOSIT_MIN, '12'.repeat(32));
  const f = (await r.game.http('POST', '/play/deposit/find', a.address, lost.body(st), IP)) as { found: boolean };
  assert.equal(f.found, true);
  assert.equal(r.game.registry.openAll(a.address).length, DEPOSITS_OPEN_MAX + 1);
});

test('find: a found deposit is refunded by the keyless sweep after its expiry like any other', async () => {
  const r = rig();
  const a = new Tab();
  const st = a.state(r.node.daa + 1_000n);
  r.node.fund(depositScript(st), DEPOSIT_MIN, '34'.repeat(32));
  await r.game.http('POST', '/play/deposit/find', a.address, a.body(st), IP);
  r.node.daa += 1_000n + 6_001n;
  const out = await r.game.sweep!.run();
  assert.equal(out.refunded.length, 1);
});
