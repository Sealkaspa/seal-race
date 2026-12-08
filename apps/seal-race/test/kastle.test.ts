/**
 * Kastle as the third wallet (identity/wallets.ts, identity/kastlePay.ts), against a stub of `window.kastle` that
 * behaves as Kastle 2.61.4 does (the `KastleAdapter` of `@kassealhq/sdk` reads it the same way): connect() -> true,
 * getAccount() throws "Host not connected" before connect, getNetwork() -> 'mainnet' | 'testnet-10', signMessage with
 * kaspa-wasm's signMessage, signAndBroadcastTx(networkId, SafeJSON, scripts) -> txid, string errors ("User denied"),
 * RPC errors { code, message }, and accountsChanged / networkChanged events.
 *
 * The stub signs with the Kaspa SDK of `@kassealhq/sdk` (the same kaspa-wasm family Kastle uses) and a throwaway key
 * (a BIP-340 test vector): it deserializes the SafeJSON the game builds exactly as Kastle does (`deserializeFromSafeJSON`), so a
 * request Kastle could not read fails here. Nothing touches a network.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { loadKaspaSdk } from '@kassealhq/sdk/node';
import { verifyKaspaMessage } from '../../../packages/codec/src/verified.ts';
import { walletSentNothing } from '../src/chain/recover.ts';
import {
  confirmWallet, connectWallet, installedWallets, kastleProblem, payWithWallet, readWallet, setKastlePayDeps, signWithWallet,
  WALLET_IDS, WALLET_LABEL, watchWallet, WalletProblem,
} from '../src/identity/wallets.ts';
import type { KastleUtxo, PaySdk } from '../src/identity/kastlePay.ts';
import { mismatchOf, mismatchText, setMismatch, useWalletWatch } from '../src/identity/walletWatch.ts';

// ------------------------------------------------------------------ the SDK and a throwaway key

interface Sdk extends PaySdk {
  PrivateKey: new (hex: string) => { toKeypair(): { toAddress(n: string): { toString(): string }; xOnlyPublicKey: string; publicKey: string } };
  Transaction: { deserializeFromSafeJSON(json: string): { id: string; version: number; inputs: { signatureScript: string }[] } };
  signTransaction(tx: unknown, keys: unknown[], verify: boolean): { id: string; inputs: { signatureScript: string }[] };
  signMessage(v: { message: string; privateKey: unknown }): string;
  payToScriptHashScript(redeem: string): unknown;
  addressFromScriptPublicKey(spk: unknown, network: string): { toString(): string } | undefined;
}
const sdk = loadKaspaSdk() as unknown as Sdk;
const SK = new sdk.PrivateKey('b7e151628aed2a6abf7158809cf4f3c762e7160f38b4da56a784d9045190cfef');
const KP = SK.toKeypair();
const ME = KP.toAddress('testnet-10').toString();
const ME_MAIN = KP.toAddress('mainnet').toString();
const OTHER = new sdk.PrivateKey('c90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b14e5c9').toKeypair().toAddress('testnet-10').toString();
const DEPOSIT = sdk.addressFromScriptPublicKey(sdk.payToScriptHashScript('51'), 'testnet-10')!.toString(); // a P2SH address, like a RaceDeposit's
const KAS = 100_000_000n;

// ------------------------------------------------------------------ browser globals the watcher uses

const g = globalThis as Record<string, unknown>;
g.window ??= Object.assign(new EventTarget(), { crypto: globalThis.crypto }); // the SDK's randomness looks for window.crypto
g.document ??= Object.assign(new EventTarget(), { visibilityState: 'visible' });

// ------------------------------------------------------------------ the Kastle stub

type SendMode = 'ok' | 'deny' | 'covenant' | 'invalid' | 'timeout' | 'sign-failed' | 'other-txid';

class KastleStub {
  network = 'testnet-10';
  connected = false;
  denyConnect = false;
  publicKey = KP.publicKey; // 33-byte compressed, as Kastle reports it
  sendMode: SendMode = 'ok';
  calls: unknown[][] = [];
  listeners = new Map<string, Set<(v: unknown) => void>>();
  switchedTo: string | null = null; // another account picked inside Kastle
  address(): string { return this.switchedTo ?? (this.network === 'mainnet' ? ME_MAIN : ME); }
  async connect(): Promise<boolean> {
    this.calls.push(['connect']);
    if (this.denyConnect) throw new Error('User denied');
    this.connected = true;
    return true;
  }
  async getAccount(): Promise<{ address: string; publicKey: string }> {
    if (!this.connected) throw new Error('Host not connected');
    return { address: this.address(), publicKey: this.publicKey };
  }
  async getNetwork(): Promise<string> { return this.network; }
  async signTx(): Promise<string> { throw new Error('not used by the game'); }
  async signMessage(message: string): Promise<string> {
    this.calls.push(['signMessage', message]);
    if (!this.connected) throw new Error('Host not connected');
    return sdk.signMessage({ message, privateKey: SK });
  }
  async signAndBroadcastTx(networkId: string, txJson: string, scripts?: { inputIndex: number; signType: string }[]): Promise<unknown> {
    this.calls.push(['signAndBroadcastTx', networkId, txJson, scripts]);
    if (!this.connected) throw new Error('Host not connected');
    const tx = sdk.Transaction.deserializeFromSafeJSON(txJson); // what Kastle does first ("Invalid transaction data" otherwise)
    switch (this.sendMode) {
      case 'deny': throw new Error('User denied');
      case 'covenant': throw { code: 4200, message: 'Kastle does not sign covenant (version 1+) transactions' };
      case 'invalid': throw new Error('Invalid transaction data');
      case 'timeout': throw new Error('Timeout');
      case 'sign-failed': throw new Error('Failed to sign transaction: boom');
      case 'other-txid': return 'ab'.repeat(32);
      default: {
        const signed = sdk.signTransaction(tx, [SK], true);
        assert.ok(signed.inputs.every((i) => i.signatureScript.length > 0), 'every input signed');
        return signed.id;
      }
    }
  }
  on(event: string, cb: (v: unknown) => void): void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(cb);
  }
  removeListener(event: string, cb: (v: unknown) => void): void { this.listeners.get(event)?.delete(cb); }
  emit(event: string, v: unknown): void { for (const cb of this.listeners.get(event) ?? []) cb(v); }
}

let kastle: KastleStub;
let coins: KastleUtxo[] | 'too-many' | Error;
const utxo = (amount: bigint, n: number): KastleUtxo => ({ txid: n.toString(16).padStart(2, '0').repeat(32), index: n % 3, amount, daaScore: 1_000n + BigInt(n) });

beforeEach(() => {
  kastle = new KastleStub();
  g.kastle = kastle;
  delete g.kasware;
  delete g.kaspire;
  coins = [utxo(5n * KAS, 1), utxo(3n * KAS, 2)];
  setKastlePayDeps({ utxos: async () => { if (coins instanceof Error) throw coins; return coins; }, sdk: async () => sdk });
  setMismatch(null);
});

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
async function problemOf(p: Promise<unknown>): Promise<WalletProblem> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof WalletProblem, `a WalletProblem, got ${String(e)}`);
    return e;
  }
  throw new Error('expected a WalletProblem');
}
const sends = (): unknown[][] => kastle.calls.filter((c) => c[0] === 'signAndBroadcastTx');

// ------------------------------------------------------------------ detection

test('detection: Kastle is listed third and shows when window.kastle is its provider', () => {
  assert.deepEqual([...WALLET_IDS], ['kasware', 'kaspire', 'kastle']);
  assert.equal(WALLET_LABEL.kastle, 'Kastle');
  assert.deepEqual(installedWallets(), ['kastle']);
  g.kastle = { connect: async () => true }; // no signTx: not Kastle's provider
  assert.deepEqual(installedWallets(), []);
  delete g.kastle;
  assert.deepEqual(installedWallets(), []);
});

// ------------------------------------------------------------------ connect and sign-in

test('connect: one approval, the network checked, the reported key matched to the address', async () => {
  const a = await connectWallet('kastle', 'testnet-10');
  assert.deepEqual(a, { wallet: 'kastle', address: ME, network: 'testnet-10' });
  kastle.publicKey = KP.xOnlyPublicKey; // a 32-byte x-only key is accepted too
  assert.equal((await connectWallet('kastle', 'testnet-10')).address, ME);
});

test('connect: declined, the wrong network, another key, or no Kastle are refused in words', async () => {
  kastle.denyConnect = true;
  assert.equal((await problemOf(connectWallet('kastle', 'testnet-10'))).kind, 'rejected');
  kastle.denyConnect = false;
  kastle.network = 'mainnet';
  const net = await problemOf(connectWallet('kastle', 'testnet-10'));
  assert.equal(net.kind, 'network');
  assert.match(net.message, /Switch Kastle to Testnet 10/);
  kastle.network = 'testnet-10';
  kastle.publicKey = '02' + 'ab'.repeat(32);
  assert.equal((await problemOf(connectWallet('kastle', 'testnet-10'))).kind, 'account');
  delete g.kastle;
  assert.equal((await problemOf(connectWallet('kastle', 'testnet-10'))).kind, 'missing');
});

test('connect on mainnet: a mainnet Kastle account', async () => {
  kastle.network = 'mainnet';
  assert.deepEqual(await connectWallet('kastle', 'mainnet'), { wallet: 'kastle', address: ME_MAIN, network: 'mainnet' });
});

test('sign-in: Kastle signs the kasseal-play/1 message and the server\'s verifier accepts the signature', async () => {
  const a = await connectWallet('kastle', 'testnet-10');
  const message = `kasseal-play/1 play.kasseal.com testnet-10 ${ME} 0123456789abcdef 1800000000000`;
  const sig = await signWithWallet(a, message);
  assert.match(sig, /^[0-9a-f]{128}$/);
  assert.equal(verifyKaspaMessage(message, sig, KP.xOnlyPublicKey), true);
  assert.equal(verifyKaspaMessage(message + ' ', sig, KP.xOnlyPublicKey), false);
  assert.deepEqual(kastle.calls.at(-1), ['signMessage', message]);
});

test('sign-in: a closed signing window reads as declined', async () => {
  const a = await connectWallet('kastle', 'testnet-10');
  kastle.signMessage = async () => { throw 'User denied'; }; // Kastle may reject with a plain string
  assert.equal((await problemOf(signWithWallet(a, 'm'))).kind, 'rejected');
});

// ------------------------------------------------------------------ payments

test('pay: one version-0 transaction, the payment as output 0, every input listed, Kastle signs and broadcasts, the txid checked', async () => {
  const a = await connectWallet('kastle', 'testnet-10');
  const txid = await payWithWallet(a, DEPOSIT, 2n * KAS, 'token');
  const [call] = sends();
  assert.ok(call);
  const [, networkId, txJson, scripts] = call as [string, string, string, { inputIndex: number; signType: string }[]];
  assert.equal(networkId, 'testnet-10');
  const tx = JSON.parse(txJson) as { id: string; version: number; payload: string; inputs: { utxo: { address: string; amount: string } }[]; outputs: { value: string }[] };
  assert.equal(tx.version, 0, 'version 0: not the covenant transactions Kastle 2.62.0 refuses');
  assert.equal(tx.payload, '');
  assert.equal(tx.id, txid);
  assert.equal(tx.outputs[0]!.value, (2n * KAS).toString(), 'the deposit coin is output 0 (backend.ts records index 0)');
  assert.deepEqual(scripts, tx.inputs.map((_, i) => ({ inputIndex: i, signType: 'All' })));
  assert.ok(tx.inputs.every((i) => i.utxo.address === ME), 'UTXO addresses filled, as the Kasseal app sends them');
  const fee = tx.inputs.reduce((s, i) => s + BigInt(i.utxo.amount), 0n) - tx.outputs.reduce((s, o) => s + BigInt(o.value), 0n);
  assert.ok(fee > 0n && fee < KAS / 100n, `a small network fee (${fee} sompi)`);
});

test('pay: a tip to another wallet on mainnet', async () => {
  kastle.network = 'mainnet';
  const a = await connectWallet('kastle', 'mainnet');
  const to = new sdk.PrivateKey('c90fdaa22168c234c4c6628b80dc1cd129024e088a67cc74020bbea63b14e5c9').toKeypair().toAddress('mainnet').toString();
  await payWithWallet(a, to, KAS, 'token');
  assert.equal(sends()[0]![1], 'mainnet');
});

test('pay: Kastle errors that clearly sent nothing drop the deposit key; the others keep it', async () => {
  const a = await connectWallet('kastle', 'testnet-10');
  const cases: [SendMode, boolean, WalletProblem['kind']][] = [
    ['deny', true, 'rejected'],
    ['covenant', true, 'failed'],
    ['invalid', true, 'failed'],
    ['timeout', false, 'failed'],
    ['sign-failed', false, 'failed'],
    ['other-txid', false, 'failed'],
  ];
  for (const [mode, nothing, kind] of cases) {
    kastle.sendMode = mode;
    const p = await problemOf(payWithWallet(a, DEPOSIT, 2n * KAS, 'token'));
    assert.equal(p.kind, kind, mode);
    assert.equal(walletSentNothing(p), nothing, `${mode}: ${p.message}`);
  }
});

test('pay: refused before Kastle opens (nothing sent): a storage-mass change, too little KAS, too many coins, no coin list', async () => {
  const a = await connectWallet('kastle', 'testnet-10');
  // 6 Dec: 1 KAS from coins of 0.27188700 + 0.73176400 KAS leaves a change Kaspa refuses
  coins = [utxo(27_188_700n, 1), utxo(73_176_400n, 2)];
  let p = await problemOf(payWithWallet(a, DEPOSIT, KAS, 'token'));
  assert.match(p.message, /storage mass/);
  assert.equal(walletSentNothing(p), true);
  coins = [utxo(KAS, 1)];
  p = await problemOf(payWithWallet(a, DEPOSIT, 5n * KAS, 'token'));
  assert.match(p.message, /not hold enough KAS/);
  assert.equal(walletSentNothing(p), true);
  coins = 'too-many';
  assert.equal(walletSentNothing(await problemOf(payWithWallet(a, DEPOSIT, KAS, 'token'))), true);
  coins = new Error('offline');
  assert.equal(walletSentNothing(await problemOf(payWithWallet(a, DEPOSIT, KAS, 'token'))), true);
  coins = [];
  assert.equal(walletSentNothing(await problemOf(payWithWallet(a, DEPOSIT, KAS, 'token'))), true);
  assert.equal(sends().length, 0, 'Kastle never opened');
});

test('pay: Kastle switched network after sign-in: refused before its window, nothing sent', async () => {
  const a = await connectWallet('kastle', 'testnet-10');
  kastle.network = 'mainnet';
  const p = await problemOf(payWithWallet(a, DEPOSIT, KAS, 'token'));
  assert.equal(p.kind, 'network');
  assert.equal(walletSentNothing(p), true);
  assert.equal(sends().length, 0);
});

test('pay: a Kastle without signAndBroadcastTx is refused (nothing sent)', async () => {
  const a = await connectWallet('kastle', 'testnet-10');
  (kastle as { signAndBroadcastTx?: unknown }).signAndBroadcastTx = undefined;
  assert.equal(walletSentNothing(await problemOf(payWithWallet(a, DEPOSIT, KAS, 'token'))), true);
});

test('kastleProblem: Kastle\'s strings and codes', () => {
  assert.equal(kastleProblem('User denied', 'send').kind, 'rejected');
  assert.equal(kastleProblem(new Error('Host not connected'), 'send').kind, 'account');
  assert.equal(kastleProblem(new Error('Extension is not initialized'), 'connect').kind, 'missing');
  assert.equal(kastleProblem({ code: 4001, message: 'x' }, 'send').kind, 'rejected');
  assert.equal(walletSentNothing(kastleProblem({ code: 4200, message: 'no' }, 'send')), true);
  assert.equal(walletSentNothing(kastleProblem(new Error('Timeout'), 'send')), false);
  assert.equal(walletSentNothing(kastleProblem(new Error('something else'), 'send')), false);
});

// ------------------------------------------------------------------ a wallet switch while signed in

test('switch: network and account events from Kastle raise the overlay; back again clears it', async () => {
  await connectWallet('kastle', 'testnet-10');
  const known: { address: string | null; network: string | null } = { address: null, network: null };
  const stop = watchWallet('kastle', (seen) => {
    if (seen.address) known.address = seen.address;
    if (seen.network) known.network = seen.network;
    setMismatch(mismatchOf(ME, 'testnet-10', known));
  });
  await flush();
  assert.equal(useWalletWatch.getState().mismatch, null);
  kastle.network = 'mainnet';
  kastle.emit('networkChanged', 'mainnet');
  await flush();
  const m = useWalletWatch.getState().mismatch;
  assert.equal(m?.kind, 'network');
  assert.equal(mismatchText(m!).title, 'Switch your wallet back to Testnet 10');
  kastle.network = 'testnet-10';
  kastle.emit('networkChanged', 'testnet-10');
  await flush();
  assert.equal(useWalletWatch.getState().mismatch, null);
  kastle.switchedTo = OTHER;
  kastle.emit('accountsChanged', [OTHER]);
  await flush();
  assert.deepEqual(useWalletWatch.getState().mismatch, { kind: 'account', now: OTHER, signedAs: ME });
  stop();
  assert.equal(kastle.listeners.get('networkChanged')?.size ?? 0, 0, 'unsubscribed');
});

test('switch: readWallet and the check before a payment (no window); an unconnected Kastle tells no account', async () => {
  assert.deepEqual(await readWallet('kastle'), { address: null, network: 'testnet-10' }); // "Host not connected"
  await connectWallet('kastle', 'testnet-10');
  assert.deepEqual(await readWallet('kastle'), { address: ME, network: 'testnet-10' });
  await confirmWallet('kastle', ME, 'testnet-10');
  kastle.network = 'mainnet';
  const p = await problemOf(confirmWallet('kastle', ME, 'testnet-10'));
  assert.equal(p.kind, 'network');
  assert.equal(useWalletWatch.getState().mismatch?.kind, 'network');
  assert.equal(kastle.calls.filter((c) => c[0] === 'connect').length, 1, 'no window opened by the checks');
});
