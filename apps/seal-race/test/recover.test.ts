/** Race on Kaspa: what the tab does with a deposit key it holds (recover.ts), and the deposits kept aside (session.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIND_AFTER_MS, fmtReturnsIn, KEEP_KEY_MS, recoverAction, returnsInMs, walletSentNothing } from '../src/chain/recover.ts';
// shaped like identity/wallets.ts WalletProblem (that module needs the browser)
class WalletProblem extends Error {
  readonly kind: string;
  constructor(kind: string, message: string) { super(message); this.kind = kind; }
}
import { clearDeposit, dropParked, loadDeposit, loadParked, parkDeposit, saveDeposit } from '../src/chain/session.ts';
import type { DepositRecord } from '../src/chain/session.ts';

// a localStorage for node
const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k),
};

const OWNER = 'kaspatest:qowner';
const rec = (over: Partial<DepositRecord> = {}): DepositRecord => ({
  sessionPk: '11'.repeat(32), ownerPk: '22'.repeat(32), nonce: '33'.repeat(16), expiryDaa: 1_864_000, network: 'testnet-10', owner: OWNER, sessionSk: '44'.repeat(32),
  address: 'kaspatest:pdeposit1', fundingTxid: 'ab'.repeat(32), amount: '100000000', createdMs: 1_000_000, coins: [`${'ab'.repeat(32)}:0`], backend: 'server', ...over,
});

test('recover: a paid deposit the server has not recorded is registered again (never a dead end), whatever else the address has open', () => {
  const now = 1_000_000 + 3_600_000;
  // the case: paid, refused while another deposit was open, saved as unregistered
  assert.equal(recoverAction(rec({ phase: 'unregistered' }), null, now), 'register');
  // its answer was lost but the server has it: registering again is idempotent, then it is adopted
  assert.equal(recoverAction(rec({ phase: 'unregistered' }), 'live', now), 'register');
  // the server marked it failed (the payment was late): asked again while the key may matter
  assert.equal(recoverAction(rec(), 'failed', now), 'register');
  assert.equal(recoverAction(rec(), null, now), 'register');
  assert.equal(recoverAction(rec(), 'failed', 1_000_000 + KEEP_KEY_MS + 1), 'drop', 'past the expiry and the sweep: the keyless refund has it');
});

test('recover: open deposits are adopted, closing ones waited for, closed ones dropped', () => {
  const now = 2_000_000;
  assert.equal(recoverAction(rec(), 'live', now), 'adopt');
  assert.equal(recoverAction(rec(), 'pending', now), 'adopt');
  assert.equal(recoverAction(rec(), 'closing', now), 'wait');
  assert.equal(recoverAction(rec(), 'refunded', now), 'drop');
  assert.equal(recoverAction(rec({ phase: 'unregistered' }), 'swept', now), 'drop');
});

test('recover: a payment the wallet gave no txid for is looked for at its address (never forgotten while it may matter)', () => {
  const paying = rec({ phase: 'paying', fundingTxid: '', coins: [] });
  assert.equal(recoverAction(paying, null, 1_000_000 + 30_000), 'wait', 'the wallet window may still be open');
  assert.equal(recoverAction(paying, null, 1_000_000 + FIND_AFTER_MS + 1), 'find');
  assert.equal(recoverAction(paying, 'failed', 1_000_000 + 26 * 3_600_000), 'find', 'still looked for after a day (the old rule dropped it)');
  assert.equal(recoverAction(paying, 'live', 1_000_000 + FIND_AFTER_MS + 1), 'adopt', 'found already (another tab, or a find)');
  assert.equal(recoverAction(paying, 'swept', 1_000_000 + FIND_AFTER_MS + 1), 'drop');
  assert.equal(recoverAction(paying, null, 1_000_000 + KEEP_KEY_MS + 1), 'drop', 'past the expiry and the sweep');
});

test('recover: the session key is forgotten after a failed payment only when the wallet clearly sent nothing', () => {
  assert.equal(walletSentNothing(new WalletProblem('rejected', 'You closed the wallet window.')), true);
  assert.equal(walletSentNothing(new WalletProblem('missing', 'Kaspire is not installed.')), true);
  assert.equal(walletSentNothing(new WalletProblem('network', 'Switch KasWare to Mainnet and try again.')), true);
  assert.equal(walletSentNothing(new WalletProblem('failed', 'Your wallet could not build this payment: its coins would leave a change too small for Kaspa (storage mass). Try a slightly different amount, or compound your UTXOs in the wallet. Nothing was sent.')), true);
  // the wallet may have broadcast: keep the key
  assert.equal(walletSentNothing(new WalletProblem('failed', 'The wallet did not return a transaction id.')), false);
  assert.equal(walletSentNothing(new WalletProblem('failed', 'submit timed out')), false);
  assert.equal(walletSentNothing(new Error('network error')), false);
  assert.equal(walletSentNothing(undefined), false);
});

test('recover: when an open deposit comes back by itself', () => {
  assert.equal(returnsInMs(1_000_000n, 400_000n), 60_000_000);
  assert.equal(returnsInMs(1_000n, 2_000n), 0);
  assert.equal(fmtReturnsIn(16 * 3_600_000), 'in about 16 h');
  assert.equal(fmtReturnsIn(40 * 60_000), 'in about 40 min');
  assert.equal(fmtReturnsIn(60_000), 'soon');
});

test('session: deposits kept aside are never lost: parked per player, replaced by address, dropped one by one; the saved slot is separate', () => {
  mem.clear();
  const a = rec({ address: 'kaspatest:pA', phase: 'unregistered' });
  const b = rec({ address: 'kaspatest:pB' });
  saveDeposit(b);
  parkDeposit(a);
  parkDeposit({ ...a, phase: undefined } as DepositRecord);
  assert.deepEqual(loadParked('testnet-10', OWNER).map((x) => x.address), ['kaspatest:pA'], 'one copy per deposit');
  assert.equal(loadParked('testnet-10', OWNER)[0]!.phase, undefined, 'the newer copy wins');
  parkDeposit(b);
  assert.equal(loadParked('testnet-10', OWNER).length, 2);
  assert.equal(loadDeposit('testnet-10', OWNER)?.address, 'kaspatest:pB', 'the slot is untouched');
  assert.deepEqual(loadParked('testnet-10', 'kaspatest:qother'), [], 'per player');
  assert.deepEqual(loadParked('mainnet', OWNER), [], 'per network');
  dropParked('testnet-10', OWNER, 'kaspatest:pA');
  assert.deepEqual(loadParked('testnet-10', OWNER).map((x) => x.address), ['kaspatest:pB']);
  dropParked('testnet-10', OWNER, 'kaspatest:pB');
  assert.equal(mem.has(`sealrace.deposit.parked.testnet-10.${OWNER}`), false);
  clearDeposit('testnet-10', OWNER);
  // a corrupt entry reads as empty, never throws
  mem.set(`sealrace.deposit.parked.testnet-10.${OWNER}`, '{not json');
  assert.deepEqual(loadParked('testnet-10', OWNER), []);
});
