/**
 * The Shop in the builder (`src/shop.ts`, `src/shapes/shop.ts`; packages/contracts/shop/v1): the programs and constants
 * against the committed build, the vectors produced with the covenant VM (prices, addresses, catalogue refusals, records),
 * the strict payload codec of kinds 09 and 0C, every shape, the re-point helper and the pre-broadcast check.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fromHex, toHex } from '@kasseal/codec';
import {
  LOCKER_SUFFIX_HEX, LOCKER_TAGS, LOCKER_TEMPLATE_HASH, SHOP_BUILDS, SHOP_CLOSE_FEE_CAP, SHOP_LOCKER_KAS, SHOP_RETIRE_FEE_CAP, SHOP_TAGS, ShopRefused,
  assemble, buildLockerClose, buildSetCatalogue, buildShopBuy, buildShopOpen, buildShopRetire, checkShopTx, decodeCatalogueRecord, decodeLockerProgram, decodeShopProgram, decodeShopReceipt,
  encodeCatalogueRecord, encodeShopReceipt, isFullySigned, lockerProgram, lockerScript, p2pkScript, plainTx, repointShopPurchase, shopCatalogueProblem, shopFundScript, shopProgram,
  shopQuote, shopScript, signWithKeys, type LockerState,
} from '../src/index.ts';
import './helpers.ts';
import { KAS, admin, adminFunding, buyer, buyerFunding, lockerCell, ownedOf, shopCell, thief } from './shop-world.ts';

const ART = new URL('../../contracts/shop/v1/artifacts/', import.meta.url);
const MANIFEST = JSON.parse(readFileSync(new URL('manifest.json', ART), 'utf8'));
const VECTORS = JSON.parse(readFileSync(new URL('vectors.json', ART), 'utf8'));

function refusedWith(rule: string, f: () => unknown): void {
  assert.throws(f, (e: unknown) => {
    assert.ok(e instanceof ShopRefused, `expected ShopRefused, got ${String(e)}`);
    assert.equal(e.rule, rule, `rule of: ${e.message}`);
    return true;
  });
}

test('programs, tags and constants are the committed build', () => {
  assert.equal(LOCKER_SUFFIX_HEX, MANIFEST.locker.suffix.hex);
  assert.equal(createHash('sha256').update(fromHex(LOCKER_SUFFIX_HEX)).digest('hex'), MANIFEST.locker.suffix.sha256);
  assert.equal(LOCKER_TEMPLATE_HASH, MANIFEST.locker.templateHash);
  assert.equal(LOCKER_TAGS.buy, MANIFEST.locker.entries.__covenant_entrypoint_auth_buy);
  assert.equal(LOCKER_TAGS.close, MANIFEST.locker.entries.__covenant_entrypoint_auth_close);
  for (const n of ['buy', 'open', 'setCatalogue', 'retire'] as const) assert.equal(SHOP_TAGS[n], MANIFEST.shop.entries[`__covenant_entrypoint_auth_${n}`]);
  for (const net of ['tn10', 'mainnet'] as const) {
    const m = MANIFEST.shop.networks[net];
    const b = SHOP_BUILDS[net];
    assert.equal(b.suffix, m.suffix.hex);
    assert.equal('0000' + b.fundScript, m.fundSpk);
    assert.equal(b.fundAddress, m.fundAddress);
    assert.equal(b.fundIsPlaceholder, m.fundIsPlaceholder);
    assert.equal(b.genesisPrices, m.genesisCatalogue.prices);
    // The fund's script is the address's P2PK script (the SDK decodes the address).
    assert.equal(toHex(shopFundScript(net)), toHex(p2pkScript(b.fundAddress)));
  }
  assert.equal(SHOP_BUILDS.mainnet.fundAddress, 'kaspa:qpy0rvs9mkfa66vnhre4dwsc4c0nu8jhvk0jlfzvq7x8pejjezpujpyrwecl6');
  assert.equal(SHOP_BUILDS.mainnet.fundIsPlaceholder, false);
  assert.equal(BigInt(MANIFEST.constants.shop.LOCKER_KAS), SHOP_LOCKER_KAS);
  assert.equal(BigInt(MANIFEST.constants.shop.RETIRE_FEE_CAP), SHOP_RETIRE_FEE_CAP);
  assert.equal(BigInt(MANIFEST.constants.locker.CLOSE_FEE_CAP), SHOP_CLOSE_FEE_CAP);
});

test('vectors: prices, addresses, catalogue refusals and records agree with build.py', () => {
  const genesis = { prices: fromHex(VECTORS.catalogue.prices), bundles: fromHex(VECTORS.catalogue.bundles) };
  for (const q of VECTORS.quotes) {
    const c = q.prices ? { prices: fromHex(q.prices), bundles: fromHex(q.bundles) } : genesis;
    const got = shopQuote(c, q.kind, q.index, fromHex(q.owned));
    if (q.refused) {
      assert.equal(got, undefined, q.name);
      continue;
    }
    assert.ok(got, q.name);
    assert.equal(got.priceKas, q.price, q.name);
    assert.equal(got.code, q.code, q.name);
    assert.equal(toHex(got.newOwned), q.newOwned, q.name);
    assert.equal(toHex(encodeShopReceipt(got)), q.receipt, q.name);
    assert.deepEqual(decodeShopReceipt(fromHex(q.receipt)), { code: q.code, priceKas: q.price, newOwned: fromHex(q.newOwned) });
  }
  for (const b of VECTORS.catalogueProblems) assert.ok(shopCatalogueProblem(fromHex(b.prices), fromHex(b.bundles)), b.name);
  assert.equal(shopCatalogueProblem(genesis.prices, genesis.bundles), undefined);
  for (const a of VECTORS.addresses) {
    const s = a.state;
    const spk = a.program === 'locker'
      ? lockerScript({ shopId: fromHex(s.shopId), ownerPk: fromHex(s.ownerPk), owned: fromHex(s.owned), version: BigInt(s.version) })
      : shopScript(a.program.slice(5), { version: BigInt(s.version), adminPk: fromHex(s.adminPk), prices: fromHex(s.prices), bundles: fromHex(s.bundles) });
    assert.equal('0000' + toHex(spk), a.spk, a.name);
  }
  for (const r of VECTORS.catalogueRecords) {
    assert.equal(toHex(encodeCatalogueRecord(BigInt(r.version))), r.payload);
    assert.deepEqual(decodeCatalogueRecord(fromHex(r.payload)), { version: BigInt(r.version) });
  }
});

test('payload codec: strict decode of kinds 09 and 0C', () => {
  const good = encodeShopReceipt({ code: 7, priceKas: 100, newOwned: ownedOf(2, 7) });
  assert.ok(decodeShopReceipt(good));
  const bad = (f: (p: Uint8Array) => Uint8Array): void => assert.equal(decodeShopReceipt(f(good.slice())), undefined);
  bad((p) => p.subarray(0, 39));
  bad((p) => Uint8Array.from([...p, 0]));
  bad((p) => ((p[0] = 0x4c), p));
  bad((p) => ((p[2] = 2), p));
  bad((p) => ((p[3] = 0x0c), p));
  bad((p) => ((p[5] = 0), p)); // code 0
  bad((p) => ((p[5] = 32), p)); // code 32
  bad((p) => ((p[4] = 0x80), (p[5] = 4), p)); // bundle 4
  bad((p) => ((p[6] = 0), (p[7] = 0), p)); // price 0
  bad((p) => ((p[8 + 3] = 2), p)); // flag 2
  bad((p) => ((p[8] = 1), p)); // slot 0 set
  bad((p) => ((p[8 + 7] = 0), p)); // bought item not set
  assert.ok(decodeShopReceipt(encodeShopReceipt({ code: 0x8000, priceKas: 150, newOwned: ownedOf(7, 8) })));
  assert.equal(decodeCatalogueRecord(encodeCatalogueRecord(1n)), undefined, 'version 1 is genesis, never a change');
  assert.equal(decodeCatalogueRecord(Uint8Array.from([0x4b, 0x47, 1, 0x0c, 0, 2, 0])), undefined);
  assert.equal(decodeCatalogueRecord(Uint8Array.from([0x4b, 0x47, 1, 0x09, 0, 2])), undefined);
  assert.throws(() => encodeCatalogueRecord(65_536n));
  // random byte strings: anything that decodes re-encodes to the same bytes
  let seed = 0x5eed;
  const rnd = (): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed >> 16);
  for (let n = 0; n < 500; n++) {
    const p = Uint8Array.from({ length: rnd() % 49 }, () => rnd() & 0xff);
    if (n % 3 === 0 && p.length >= 4) p.set([0x4b, 0x47, 1, 0x09]);
    const r = decodeShopReceipt(p);
    assert.ok(r === undefined || toHex(encodeShopReceipt(r)) === toHex(p));
  }
});

test('state codecs round-trip; a decoded Locker must be well formed', () => {
  const s = shopCell();
  assert.deepEqual(decodeShopProgram('tn10', shopProgram('tn10', s.catalogue)), s.catalogue);
  assert.equal(decodeShopProgram('mainnet', shopProgram('tn10', s.catalogue)), undefined, 'a tn10 Shop is not a mainnet Shop');
  const l = lockerCell();
  assert.deepEqual(decodeLockerProgram(lockerProgram(l.state)), l.state);
  const bad: LockerState = { ...l.state, owned: Uint8Array.from([1, ...new Array(31).fill(0)]) };
  assert.equal(decodeLockerProgram(lockerProgram(bad)), undefined);
});

test('open: layout, genesis, price, receipt; refusals', () => {
  const s = shopCell();
  for (const [kind, index, price] of [[0, 2, 750], [1, 0, 1000], [0, 3, 200]] as const) { // the tn10 genesis price list (networks.json)
    const r = buildShopOpen({ shop: s, kind, index, funding: [buyerFunding()], changeAddress: buyer.address, ownerAddress: buyer.address });
    const t = plainTx(r.built);
    assert.equal(t.outputs[2]!.value, BigInt(price) * KAS);
    assert.equal(t.outputs[2]!.script, toHex(shopFundScript('tn10')));
    assert.equal(t.outputs[1]!.covenant?.covenantId, r.locker!.covenantId);
    assert.equal(t.outputs[1]!.covenant?.authorizingInput, 0);
    assert.equal(t.outputs[0]!.covenant?.covenantId, s.covenantId);
    assert.equal(r.quote!.priceKas, price);
    assert.ok(r.fee < 5_000_000n, `fee ${r.fee}`);
    assert.deepEqual(r.built.inputsToSign.map((x) => x.slot.sighashType), [1]);
  }
  refusedWith('nothing-to-buy', () => buildShopOpen({ shop: s, kind: 0, index: 9, funding: [buyerFunding()], changeAddress: buyer.address, ownerAddress: buyer.address }));
  refusedWith('owner', () => buildShopOpen({ shop: s, kind: 0, index: 2, funding: [buyerFunding()], changeAddress: buyer.address, ownerAddress: thief.address }));
  refusedWith('price', () => buildShopOpen({ shop: s, kind: 0, index: 2, funding: [buyerFunding()], changeAddress: buyer.address, ownerAddress: buyer.address, expectedPriceKas: 90 }));
});

test('buy: layout, the owned-part discount, 0x81 slots; refusals', () => {
  const s = shopCell();
  for (const [owned, kind, index, price] of [[ownedOf(2), 0, 7, 500], [ownedOf(2), 1, 0, 1000], [ownedOf(7), 1, 0, 500], [ownedOf(8), 1, 0, 500]] as const) {
    const r = buildShopBuy({ shop: s, locker: lockerCell(buyer, owned), kind, index, funding: [buyerFunding()], changeAddress: buyer.address });
    const t = plainTx(r.built);
    assert.equal(t.outputs[2]!.value, BigInt(price) * KAS);
    assert.equal(t.outputs[1]!.covenant?.authorizingInput, 1);
    assert.deepEqual(r.built.inputsToSign.map((x) => [x.index, x.slot.kind, x.slot.sighashType]), [[1, 'locker-owner', 0x81], [2, 'p2pk', 0x81]]);
    assert.equal(toHex(r.locker!.state.owned), toHex(r.quote!.newOwned));
  }
  refusedWith('nothing-to-buy', () => buildShopBuy({ shop: s, locker: lockerCell(buyer, ownedOf(7, 8)), kind: 1, index: 0, funding: [buyerFunding()], changeAddress: buyer.address }));
  refusedWith('locker', () => buildShopBuy({ shop: { ...s, covenantId: 'ab'.repeat(32) }, locker: lockerCell(), kind: 0, index: 7, funding: [buyerFunding()], changeAddress: buyer.address }));
  const r = buildShopBuy({ shop: s, locker: lockerCell(), kind: 0, index: 7, funding: [buyerFunding()], changeAddress: buyer.address, sighashType: 1 });
  assert.deepEqual(r.built.inputsToSign.map((x) => x.slot.sighashType), [1, 1]);
});

test('re-point: a signed 0x81 buy moves to a newer Shop cell with the same signatures', () => {
  const s = shopCell();
  const r = buildShopBuy({ shop: s, locker: lockerCell(), kind: 0, index: 7, funding: [buyerFunding()], changeAddress: buyer.address });
  signWithKeys(r.built, () => buyer.priv);
  assert.ok(isFullySigned(r.built));
  const moved = repointShopPurchase(r.built, shopCell('tn10', 0x5b));
  assert.notEqual(moved.txid, r.built.txid);
  const a = plainTx(r.built);
  const b = plainTx(moved);
  assert.deepEqual(b.outputs, a.outputs);
  assert.equal(b.payload, a.payload);
  for (let i = 1; i < a.inputs.length; i++) assert.equal(moved.tx.inputs[i]!.signatureScript, r.built.tx.inputs[i]!.signatureScript);
  assert.equal(b.inputs[0]!.transactionId, shopCell('tn10', 0x5b).outpoint.txid);
  // Refused: a new catalogue, another lineage, the same cell, SIGHASH_ALL signatures, an open.
  const next = { ...s, outpoint: shopCell('tn10', 0x5c).outpoint, catalogue: { ...s.catalogue, version: 2n } };
  refusedWith('repoint', () => repointShopPurchase(r.built, next));
  refusedWith('repoint', () => repointShopPurchase(r.built, { ...shopCell('tn10', 0x5d), covenantId: 'ab'.repeat(32) }));
  refusedWith('repoint', () => repointShopPurchase(r.built, s));
  const all = buildShopBuy({ shop: s, locker: lockerCell(), kind: 0, index: 7, funding: [buyerFunding()], changeAddress: buyer.address, sighashType: 1 });
  refusedWith('repoint', () => repointShopPurchase(all.built, shopCell('tn10', 0x5b)));
  const open = buildShopOpen({ shop: s, kind: 0, index: 2, funding: [buyerFunding()], changeAddress: buyer.address, ownerAddress: buyer.address });
  refusedWith('repoint', () => repointShopPurchase(open.built, shopCell('tn10', 0x5b)));
});

test('setCatalogue, retire, close', () => {
  const s = shopCell();
  const prices = s.catalogue.prices.slice();
  prices[2 * 9 + 1] = 100;
  const r = buildSetCatalogue({ shop: s, prices, bundles: s.catalogue.bundles, funding: [adminFunding()], changeAddress: admin.address });
  assert.equal(r.shop!.catalogue.version, 2n);
  assert.equal(plainTx(r.built).payload, toHex(encodeCatalogueRecord(2n)));
  assert.deepEqual(r.built.inputsToSign.map((x) => [x.index, x.slot.kind, x.slot.offset]), [[0, 'shop-admin', 124], [1, 'p2pk', 1]]);
  const badBundles = s.catalogue.bundles.slice();
  badBundles[0] = 8;
  badBundles[1] = 7;
  refusedWith('catalogue', () => buildSetCatalogue({ shop: s, prices, bundles: badBundles, funding: [adminFunding()], changeAddress: admin.address }));
  const rt = buildShopRetire({ shop: s });
  assert.ok(rt.fee <= SHOP_RETIRE_FEE_CAP);
  assert.equal(plainTx(rt.built).outputs[0]!.script, toHex(shopFundScript('tn10')));
  refusedWith('assemble', () => buildShopRetire({ shop: s, feerate: 2_000n }));
  const c = buildLockerClose({ locker: lockerCell() });
  assert.ok(c.fee <= SHOP_CLOSE_FEE_CAP);
  assert.equal(plainTx(c.built).outputs[0]!.script, toHex(p2pkScript(buyer.address)));
});

test('the pre-broadcast check refuses tampered transactions', () => {
  const s = shopCell();
  const l = lockerCell();
  const r = buildShopBuy({ shop: s, locker: l, kind: 0, index: 7, funding: [buyerFunding()], changeAddress: buyer.address });
  // The same plan with the fund output pointed at a thief.
  const plan = r.built.plan;
  const tampered = { ...plan, outputs: plan.outputs.map((o, i) => (i === 2 ? { ...o, spk: p2pkScript(thief.address) } : o)) };
  refusedWith('self-check', () => checkShopTx('buy', assemble(tampered), s, l));
  // A Locker' with an extra slot.
  const extra = { ...plan, outputs: plan.outputs.map((o, i) => (i === 1 ? { ...o, spk: lockerScript({ ...l.state, owned: ownedOf(2, 7, 8) }) } : o)) };
  refusedWith('self-check', () => checkShopTx('buy', assemble(extra), s, l));
});
