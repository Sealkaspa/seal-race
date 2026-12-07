/** Shop purchases saved the moment the wallet returns the txid, and asked about until they settle (pendingBuys.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimDelayMs, claimOutcome, dropPendingBuy, loadPendingBuys, PENDING_BUY_KEEP_MS, savePendingBuy } from '../src/identity/pendingBuys.ts';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k),
};

const ME = 'kaspa:qme';
const tx = (n: number): string => n.toString(16).padStart(64, '0');

test('pending buys: saved per network and address, one per txid, dropped when settled, kept a week', () => {
  mem.clear();
  const now = Date.now();
  savePendingBuy('mainnet', ME, { itemId: 'galaxy-body', name: 'Galaxy', txid: tx(1), at: now });
  savePendingBuy('mainnet', ME, { itemId: 'galaxy-body', name: 'Galaxy', txid: tx(1), at: now + 5 });
  savePendingBuy('mainnet', ME, { itemId: 'crown-head', name: 'Ice Crown', txid: tx(2), at: now });
  assert.deepEqual(loadPendingBuys('mainnet', ME, now).map((b) => b.txid).sort(), [tx(1), tx(2)]);
  assert.equal(loadPendingBuys('mainnet', ME, now).length, 2, 'one entry per txid');
  assert.deepEqual(loadPendingBuys('testnet-10', ME, now), [], 'per network');
  assert.deepEqual(loadPendingBuys('mainnet', 'kaspa:qother', now), [], 'per address');
  dropPendingBuy('mainnet', ME, tx(1));
  assert.deepEqual(loadPendingBuys('mainnet', ME, now).map((b) => b.itemId), ['crown-head']);
  assert.deepEqual(loadPendingBuys('mainnet', ME, now + PENDING_BUY_KEEP_MS + 1), [], 'after a week the server\'s copy is the one that counts');
  dropPendingBuy('mainnet', ME, tx(2));
  assert.equal(mem.size, 0);
  mem.set(`sealrace.shop.pending.mainnet.${ME}`, '{not json');
  assert.deepEqual(loadPendingBuys('mainnet', ME), [], 'a corrupt entry reads as empty');
});

test('pending buys: never a dead end: the tab keeps asking (quick, then every 30 s); only owned or a real refusal settles it', () => {
  assert.equal(claimDelayMs(0), 1_500);
  assert.equal(claimDelayMs(20), 4_000);
  assert.equal(claimDelayMs(1_000), 30_000, 'no last try');
  assert.equal(claimOutcome({ status: 'owned' }), 'owned');
  assert.equal(claimOutcome({ status: 'pending' }), 'retry');
  for (const s of [0, 401, 429, 500, 502, 503]) assert.equal(claimOutcome({ error: { status: s } }), 'retry', `status ${s}`);
  for (const s of [400, 404, 409, 422]) assert.equal(claimOutcome({ error: { status: s } }), 'refused', `status ${s}`);
});
