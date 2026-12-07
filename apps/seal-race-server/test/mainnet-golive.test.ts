/**
 * The mainnet Shop: the testnet price list on mainnet, paid by plain payments (SEAL_RACE_SHOP_CONTRACT=0)
 * straight to the Kaspa dollar fund, the same address as the Shop covenant's mainnet build (networks.json).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { SHOP_BUNDLES, SHOP_ITEMS, shopBundlesFor, shopItemsFor } from '@kasseal/seal-race-net';
import { loadIdentityConfig } from '../src/identity/config.ts';
import { decodeAddress } from '../src/identity/kaspa.ts';
import { Identity } from '../src/identity/service.ts';
import { SHOP_SLOTS } from '../src/identity/chain/shop.ts';
import { createChainGame } from '../src/identity/chain/index.ts';
import { FakeNode } from '../src/identity/chain/fakeNode.ts';
import { IdentityStore } from '../src/identity/store.ts';

/** The Kaspa Dollar fund (the Shop covenant's mainnet build pays the same address). */
const KSD_FUND = 'kaspa:qpy0rvs9mkfa66vnhre4dwsc4c0nu8jhvk0jlfzvq7x8pejjezpujpyrwecl6';

/** The price list, by Shop slot, in KAS; the bundle [7, 8] at 1,000 KAS. */
const PRICES: Record<string, number> = { '2': 750, '3': 200, '4': 600, '6': 400, '7': 500, '8': 500, '10': 300 };
const BUNDLE = { parts: [7, 8], price: 1000 };

// the Shop covenant's build outputs (in the image's build context too); networks.json, their input, only in the repo
const ART = new URL('../../../packages/contracts/shop/v1/', import.meta.url);
const MANIFEST = JSON.parse(readFileSync(new URL('artifacts/manifest.json', ART), 'utf8')) as { shop: { networks: Record<string, { fundAddress: string; fundIsPlaceholder: boolean }> } };
const NETWORKS_JSON = new URL('networks.json', ART);
const slotOf = (id: string): string => String(SHOP_SLOTS[id] ?? '?');

test('mainnet shop: the fund address is the Kaspa dollar fund, character for character the Shop covenant\'s mainnet fundAddress', () => {
  assert.equal(MANIFEST.shop.networks['mainnet']!.fundAddress, KSD_FUND);
  assert.equal(MANIFEST.shop.networks['mainnet']!.fundIsPlaceholder, false);
  if (existsSync(NETWORKS_JSON)) {
    const n = JSON.parse(readFileSync(NETWORKS_JSON, 'utf8')) as { slots: Record<string, string>; networks: Record<string, { fundAddress: string }> };
    assert.equal(n.networks['mainnet']!.fundAddress, KSD_FUND);
    for (const [slot, id] of Object.entries(n.slots)) assert.equal(slotOf(id), slot, `slot ${slot}`);
  }
  const a = decodeAddress(KSD_FUND);
  assert.equal(a.prefix, 'kaspa');
  const cfg = loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'mainnet', SEAL_RACE_SHOP_ADDRESS: KSD_FUND });
  assert.equal(cfg.shopAddress, KSD_FUND);
  assert.equal(cfg.tryOn, false, 'sales: no free try-on unless SEAL_RACE_TRY_ON=1');
});

test('mainnet shop: the items on sale and their prices are the published list (the same as testnet-10)', () => {
  const sold = Object.fromEntries(shopItemsFor('mainnet').map((i) => [slotOf(i.id), i.priceKas]));
  // slots 7 and 8 are sold only inside the bundle: their prices are its parts' shares
  const parts = Object.fromEntries(SHOP_ITEMS.filter((i) => i.setOnly && i.networks.includes('mainnet')).map((i) => [slotOf(i.id), i.priceKas]));
  assert.deepEqual({ ...sold, ...parts }, PRICES);
  assert.deepEqual(Object.keys(parts).sort(), ['7', '8']);
  const bundles = shopBundlesFor('mainnet');
  assert.equal(bundles.length, 1);
  assert.deepEqual(bundles[0]!.items.map(slotOf).map(Number), BUNDLE.parts);
  assert.equal(bundles[0]!.priceKas, BUNDLE.price);
  // the same list as testnet-10
  assert.deepEqual(shopItemsFor('mainnet'), shopItemsFor('testnet-10'));
  assert.deepEqual(shopBundlesFor('mainnet'), shopBundlesFor('testnet-10'));
});

test('mainnet shop: items not on sale stay off (the Gold Seal is earned, the scarf is free, the jacket is not in the catalogue)', () => {
  const ids = new Set(shopItemsFor('mainnet').map((i) => i.id));
  for (const off of ['test-gold-body', 'scarf-neck', 'jacket-body', 'fedora-head', 'glasses-face']) assert.equal(ids.has(off), false, off);
  assert.equal(SHOP_ITEMS.some((i) => i.id === 'jacket-body'), false);
  assert.equal(SHOP_BUNDLES.every((b) => b.priceKas > 0), true);
});

test('mainnet shop: /play/config carries the KSD address; without a shop address the shop is closed', () => {
  const on = new Identity({ ...loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'mainnet', SEAL_RACE_SHOP_ADDRESS: KSD_FUND }), dataDir: '', kassealApi: '' }, []);
  assert.equal(on.config().shopAddress, KSD_FUND);
  assert.equal(on.config().network, 'mainnet');
  const off = new Identity({ ...loadIdentityConfig({ SEAL_RACE_KASPA_NETWORK: 'mainnet' }), dataDir: '', kassealApi: '' }, []);
  assert.equal(off.config().shopAddress, null);
});

test('mainnet: the sponsor wallet is off: no key, no offer, the sponsored route answers sponsor-off', async () => {
  // the switches mainnet.compose.yml sets, with an empty sponsor key file
  const env = {
    SEAL_RACE_KASPA_NETWORK: 'mainnet', SEAL_RACE_ON_CHAIN: '1', SEAL_RACE_WALLET_REQUIRED: '1', SEAL_RACE_CHAT_ON_CHAIN: '1',
    SEAL_RACE_CHAIN_SWEEP: '1', SEAL_RACE_SHOP_CONTRACT: '0', SEAL_RACE_SHOP_ADDRESS: KSD_FUND, SEAL_RACE_SPONSOR_KEY_FILE: '',
  };
  const idCfg = loadIdentityConfig(env);
  const node = new FakeNode({ network: 'mainnet' });
  const game = createChainGame(idCfg, new IdentityStore(''), () => {}, undefined, env, node)!;
  assert.ok(game);
  assert.equal(game.cfg.sweep, true);
  assert.equal(game.cfg.shop.enabled, false, 'plain payments: the Shop covenant is not used');
  assert.equal(game.sponsor, null);
  assert.equal(game.configWire().sponsor, false);
  const player = KSD_FUND; // any mainnet P2PK address
  assert.equal(game.meExtras(player, '1.1.1.1').sponsorOffer, false);
  await assert.rejects(game.http('POST', '/play/deposit/sponsored', player, { sessionPk: '00'.repeat(32), depositId: '00'.repeat(16) }, '1.1.1.1'),
    (e: unknown) => (e as { code?: string }).code === 'sponsor-off');
  game.stop();
});
