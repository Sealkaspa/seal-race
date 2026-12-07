/** One rule for every recorded action (chain/state.ts spendBlock) and the wallet switch (identity/walletWatch.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spendBlock, spendBlockText } from '../src/chain/state.ts';
import type { DepositView } from '../src/chain/state.ts';
import { canRace, canRecord, MIN_KEEP, RECORD_FEE } from '../src/chain/money.ts';
import { sendText } from '../src/chain/ownSends.ts';
import { mismatchOf, mismatchText, shortAddr } from '../src/identity/walletWatch.ts';

const dep = (values: bigint[]): DepositView => ({ values, value: values.reduce((a, b) => a + b, 0n) } as unknown as DepositView);
const full = dep([33_333_334n, 33_333_333n, 33_333_333n]);

test('a deposit that can race: race, emote and chat all go', () => {
  for (const what of ['race', 'emote', 'chat'] as const) assert.equal(spendBlock({ deposit: full, otherTab: false }, what), null, what);
});

test('after a withdraw (no deposit): no race, no emote, no chat; the words ask for a deposit', () => {
  for (const what of ['race', 'emote', 'chat'] as const) assert.equal(spendBlock({ deposit: null, otherTab: false }, what), 'no-deposit', what);
  assert.equal(spendBlockText('no-deposit', 'race'), 'Deposit to race');
  assert.equal(spendBlockText('no-deposit', 'emote'), 'Deposit to send emotes');
  const note = sendText({ id: 1, kind: 'emote', n: 1, state: 'blocked', block: 'no-deposit', at: 0 });
  assert.deepEqual(note, { text: 'Deposit to send emotes', sub: 'each one is a Kaspa transaction' });
});

test('a deposit below the race gate: top up to race; an emote goes while one record still fits, the same money rule', () => {
  const low = dep([MIN_KEEP + RECORD_FEE * 3n]);
  assert.equal(canRace(low.values), false);
  assert.equal(spendBlock({ deposit: low, otherTab: false }, 'race'), 'top-up');
  assert.equal(spendBlock({ deposit: low, otherTab: false }, 'emote'), canRecord(low.values[0]!) ? null : 'top-up');
  const spent = dep([MIN_KEEP]);
  assert.equal(spendBlock({ deposit: spent, otherTab: false }, 'emote'), 'top-up', 'nothing above the floor: no emote');
  assert.equal(spendBlock({ deposit: spent, otherTab: false }, 'chat'), 'top-up');
});

test('another tab or a switched wallet blocks everything, before the money', () => {
  assert.equal(spendBlock({ deposit: full, otherTab: true }, 'race'), 'other-tab');
  for (const what of ['race', 'emote', 'chat'] as const) assert.equal(spendBlock({ deposit: full, otherTab: false }, what, true), 'wallet');
});

test('wallet switch: another account, another network, back again', () => {
  const me = 'kaspatest:qr0u0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaalyyq';
  const other = 'kaspatest:qr7xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbx3yz';
  assert.equal(mismatchOf(me, 'testnet-10', { address: me, network: 'testnet-10' }), null);
  assert.equal(mismatchOf(me, 'testnet-10', { address: null, network: null }), null, 'nothing known: no block');
  const acct = mismatchOf(me, 'testnet-10', { address: other, network: 'testnet-10' });
  assert.deepEqual(acct, { kind: 'account', now: other, signedAs: me });
  assert.match(mismatchText(acct!).body, /switched to qr7x…x3yz\. This session is signed in as qr0u…lyyq\. Switch back/);
  const net = mismatchOf(me, 'testnet-10', { address: me, network: 'mainnet' });
  assert.equal(net?.kind, 'network');
  assert.equal(mismatchText(net!).title, 'Switch your wallet back to Testnet 10');
  assert.equal(shortAddr(me), 'qr0u…lyyq');
});
