/** The Shop contract on the client (chain/shopRules.ts, chain/shop.ts): the contract's price rule and the re-point path on the fake chain. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeShopReceipt, p2pkAddress } from '../src/chain/codec.ts';
import { fromHex, newSecretKey, toHex, xOnlyPublicKey } from '../src/chain/crypto.ts';
import { FakeChain } from '../src/chain/fakeChain.ts';
import { codeOf, contractPrice, defaultCatalogue, emptyOwned, itemIdsOf, ownedAfter, ownedOf, purchaseOf } from '../src/chain/shopRules.ts';
import type { ChainTx } from '../src/chain/codec.ts';

const cat = defaultCatalogue();

test('prices (price list): Gold Chain 400, The Sutton Package 1,000, a part you own comes off at its share', () => {
  assert.equal(contractPrice(purchaseOf('kaspa-chain-neck')!, emptyOwned(), cat), 400);
  assert.equal(contractPrice(purchaseOf('sutton-package')!, emptyOwned(), cat), 1000);
  assert.equal(contractPrice(purchaseOf('sutton-package')!, ownedOf(['fedora-head']), cat), 500);
  assert.equal(contractPrice(purchaseOf('scarf-neck')!, emptyOwned(), cat), null, 'the Racing Scarf is free, never sold');
  assert.equal(contractPrice(purchaseOf('test-gold-body')!, emptyOwned(), cat), null, 'the Gold Seal is earned, never sold');
  assert.equal(contractPrice(purchaseOf('sutton-package')!, ownedOf(['fedora-head', 'glasses-face']), cat), null, 'nothing to buy');
  assert.equal(contractPrice(purchaseOf('fedora-head')!, ownedOf(['fedora-head']), cat), null, 'already owned');
  assert.equal(contractPrice({ kind: 0, index: 9 }, emptyOwned(), cat), null, 'the jacket is not on sale');
  assert.equal(codeOf(purchaseOf('sutton-package')!), 0x8000);
  assert.deepEqual(itemIdsOf(ownedAfter(purchaseOf('sutton-package')!, emptyOwned(), cat)).sort(), ['fedora-head', 'glasses-face']);
});

function world() {
  let now = 5_000_000;
  const q: { at: number; fn: () => void }[] = [];
  const chain = new FakeChain({ prefix: 'kaspatest', now: () => now, random: () => 0.5, schedule: (fn, ms) => { q.push({ at: now + ms, fn }); } });
  const run = (ms: number) => {
    const end = now + ms;
    for (;;) { q.sort((a, b) => a.at - b.at); const n = q[0]; if (!n || n.at > end) break; q.shift(); now = n.at; n.fn(); }
    now = end;
  };
  const pk = xOnlyPublicKey(newSecretKey());
  const owner = p2pkAddress(pk, 'kaspatest');
  chain.faucet(owner, 3_000n * 100_000_000n);
  return { chain, run, owner, ownerPk: toHex(pk) };
}

function purchase(w: ReturnType<typeof world>, id: string): ChainTx {
  const p = purchaseOf(id)!;
  const locker = w.chain.lockerOf(w.ownerPk);
  const owned = locker?.owned ?? emptyOwned();
  const price = contractPrice(p, owned, w.chain.catalogue)!;
  const cell = w.chain.shopCell();
  const coin = w.chain.utxosOf(w.owner).sort((a, b) => (a.value > b.value ? -1 : 1))[0]!;
  const need = BigInt(price) * 100_000_000n + (locker ? 0n : 200_000_000n) + 3_000_000n;
  const outputs = [
    { address: w.chain.shopAddress, value: 1_000_000_000n, covenant: w.chain.shopCovenant },
    locker ? { address: w.chain.lockerAddress(w.ownerPk), value: locker.value, covenant: locker.covenant } : { address: w.chain.lockerAddress(w.ownerPk), value: 200_000_000n, covenant: w.chain.lockerCovenantFor(cell) },
    { address: w.chain.fundAddress, value: BigInt(price) * 100_000_000n },
    { address: w.owner, value: coin.value - need },
  ];
  const payload = toHex(new Uint8Array([0x4b, 0x47, 1, 9, (codeOf(p) >> 8) & 0xff, codeOf(p) & 0xff, (price >> 8) & 0xff, price & 0xff, ...ownedAfter(p, owned, w.chain.catalogue)]));
  const inputs = [{ outpoint: cell }, ...(locker ? [{ outpoint: locker.outpoint, sig: `${'00'.repeat(64)}81` }] : []), { outpoint: coin.outpoint, sig: `${'00'.repeat(64)}81` }];
  return { kind: locker ? 'shopBuy' : 'shopOpen', inputs, outputs, payload };
}

test('the first purchase opens the Locker; a later one grows it and pays the fund the price', () => {
  const w = world();
  assert.ok(w.chain.submit(purchase(w, 'beanie-head')).ok);
  w.run(3_000);
  assert.deepEqual(itemIdsOf(w.chain.lockerOf(w.ownerPk)!.owned), ['beanie-head']);
  const tx = purchase(w, 'sutton-package');
  assert.equal(decodeShopReceipt(fromHex(tx.payload))!.priceKas, 1000);
  assert.ok(w.chain.submit(tx).ok);
  w.run(3_000);
  assert.deepEqual(itemIdsOf(w.chain.lockerOf(w.ownerPk)!.owned).sort(), ['beanie-head', 'fedora-head', 'glasses-face']);
  assert.equal(w.chain.balance(w.chain.fundAddress), 1_200n * 100_000_000n); // Beanie 200 + the Sutton Package 1,000
});

test('re-point: another buyer took the Shop cell; the same signed buy lands at the new cell', () => {
  const w = world();
  w.chain.submit(purchase(w, 'beanie-head'));
  w.run(3_000);
  const tx = purchase(w, 'crown-head');
  w.chain.contention = 1;
  const lost = w.chain.submit(tx);
  assert.equal(lost.ok, false);
  assert.equal((lost as { code: string }).code, 'shop-moved');
  const moved = { ...tx, inputs: [{ outpoint: (lost as { shopCell: { txid: string; index: number } }).shopCell }, ...tx.inputs.slice(1)] };
  assert.deepEqual(moved.inputs.slice(1), tx.inputs.slice(1), 'the buyer signatures are unchanged');
  assert.ok(w.chain.submit(moved).ok);
  w.run(5_000);
  assert.deepEqual(itemIdsOf(w.chain.lockerOf(w.ownerPk)!.owned).sort(), ['beanie-head', 'crown-head']);
});

test('a purchase that underpays the fund or lies in its receipt is refused', () => {
  const w = world();
  const tx = purchase(w, 'beanie-head');
  const cheap = { ...tx, outputs: tx.outputs.map((o, i) => (i === 2 ? { ...o, value: 99n * 100_000_000n } : o)) };
  assert.equal((w.chain.submit(cheap) as { detail: string }).detail, 'The fund output pays the price.');
  const lie = { ...tx, payload: tx.payload.slice(0, 12) + '01' + tx.payload.slice(14) };
  assert.equal(w.chain.submit(lie).ok, false);
});
