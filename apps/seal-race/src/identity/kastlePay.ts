/**
 * A payment from Kastle (deposit, Shop, tip). KasWare and Kaspire take a plain "send X KAS to Y" request and build it
 * themselves. Kastle has a `sendKaspa` too, but its arguments are not documented, so it is never called. Instead the
 * payment is built here and Kastle signs and broadcasts it with `signAndBroadcastTx(networkId, txJson, scripts)`, which
 * is documented (the `KastleAdapter` of `@kassealhq/sdk`):
 *
 *   1. the wallet's coins, from the game server's node (`GET /play/deposit/wallet`: outpoints and values);
 *   2. the Kaspa SDK's `createTransactions` builds ONE version-0 transaction: the payment as output 0, change to the
 *      player's own address, fee by mass (KIP-9 storage mass included). A wallet that needs several transactions
 *      (too many small coins) is refused before Kastle opens;
 *   3. the built transaction is checked here (version 0, no payload, output 0 is exactly the payment, every other
 *      output and every input is the player's own), then shaped like the `KastleAdapter`'s requests (the
 *      `prepareSignRequest` of `@kassealhq/sdk`: UTXO addresses filled; every input listed as
 *      `{ inputIndex, signType: 'All' }`);
 *   4. Kastle shows its confirm window, signs and submits; its answer must be the txid built here.
 *
 * Version 0 matters: Kastle's main branch (PR #406, in the 2.62.0 release) refuses dApp transactions of version 1 and
 * up (contract transactions); a plain payment is version 0 and is not affected. Every failure before step 4 says
 * "Nothing was sent." (recover.ts `walletSentNothing`), and so do the Kastle answers that clearly sent nothing
 * (wallets.ts `kastleProblem`).
 *
 * The Kaspa SDK (WASM, through `@kassealhq/sdk/web`) loads on the first Kastle payment only, as for the Shop contract.
 */
import type { KastleProvider, KastleScriptOption } from './wallets.ts';
import { kastleProblem, txidOf, WalletProblem } from './wallets.ts';

/** One coin of the player's wallet. */
export interface KastleUtxo {
  txid: string;
  index: number;
  amount: bigint;
  daaScore: bigint;
}

/** The part of the Kaspa SDK (`kaspa-wasm` 2.1.0, web or Node build, as `@kassealhq/sdk` ships it) a payment needs. */
export interface PaySdk {
  createTransactions(settings: {
    entries: unknown[];
    outputs: { address: string; amount: bigint }[];
    changeAddress: string;
    priorityFee: bigint;
    networkId: string;
  }): Promise<{ transactions: { serializeToSafeJSON(): string }[] }>;
  payToAddressScript(address: string): { version: number; script: string };
}

export interface KastlePayDeps {
  /** The wallet's coins as the game server's node sees them; 'too-many' past what it lists. Throws when unknown. */
  utxos(): Promise<KastleUtxo[] | 'too-many'>;
  sdk(): Promise<PaySdk>;
}

export interface KastlePayment {
  from: string;
  to: string;
  sompi: bigint;
  /** 'mainnet' | 'testnet-10', Kastle's network ids. */
  network: string;
}

/** The request for Kastle: the SafeJSON transaction, the inputs to sign, and its txid. */
export interface BuiltKastlePayment {
  txJson: string;
  scripts: KastleScriptOption[];
  txid: string;
  fee: bigint;
}

const nothing = (text: string): WalletProblem => new WalletProblem('failed', `${text} Nothing was sent.`);

/** `version(2 bytes) || script` as the SDK's SafeJSON writes a script public key. */
function spkHex(sdk: PaySdk, address: string): string {
  const s = sdk.payToAddressScript(address);
  return s.version.toString(16).padStart(4, '0') + s.script.toLowerCase();
}

interface SafeJsonTx {
  id?: string;
  version?: number;
  payload?: string;
  inputs?: { utxo?: { amount?: string; scriptPublicKey?: string } | null }[];
  outputs?: { value?: string; scriptPublicKey?: string }[];
}

/** Build the payment (steps 1-3 of the module comment) from `utxos`. Throws a WalletProblem saying nothing was sent. */
export async function buildKastlePayment(sdk: PaySdk, pay: KastlePayment, utxos: readonly KastleUtxo[]): Promise<BuiltKastlePayment> {
  if (pay.sompi <= 0n) throw nothing('The amount must be more than zero.');
  if (utxos.length === 0) throw nothing('The game sees no KAS in your Kastle wallet on this network yet (a payment just received needs a few seconds).');
  let fromSpk: string;
  let toSpk: string;
  try {
    fromSpk = spkHex(sdk, pay.from);
    toSpk = spkHex(sdk, pay.to);
  } catch (e) {
    throw nothing(`The payment cannot be built: ${e instanceof Error ? e.message : String(e)}.`);
  }
  const spk = sdk.payToAddressScript(pay.from);
  const entries = utxos.map((u) => ({
    address: pay.from, outpoint: { transactionId: u.txid, index: u.index }, amount: u.amount, scriptPublicKey: spk, blockDaaScore: u.daaScore, isCoinbase: false,
  }));
  let txs: { serializeToSafeJSON(): string }[];
  try {
    txs = (await sdk.createTransactions({ entries, outputs: [{ address: pay.to, amount: pay.sompi }], changeAddress: pay.from, priorityFee: 0n, networkId: pay.network })).transactions;
  } catch (e) {
    const msg = typeof e === 'string' ? e : e instanceof Error ? e.message : String(e);
    if (/storage mass/i.test(msg)) throw kastleProblem(msg, 'send');
    if (/insufficient funds/i.test(msg)) throw nothing('Your Kastle wallet does not hold enough KAS for this payment and the network fee.');
    throw nothing(`The payment cannot be built (${msg}).`);
  }
  if (txs.length !== 1) throw nothing('Your Kastle wallet holds too many small coins to pay this in one transaction. Compound them in Kastle first, then try again.');
  const json = txs[0]!.serializeToSafeJSON();
  const tx = JSON.parse(json) as SafeJsonTx;
  const outs = tx.outputs ?? [];
  const ins = tx.inputs ?? [];
  const ok = tx.version === 0 && (tx.payload ?? '') === '' && typeof tx.id === 'string' && /^[0-9a-f]{64}$/.test(tx.id)
    && outs.length >= 1 && outs[0]!.value === pay.sompi.toString() && outs[0]!.scriptPublicKey === toSpk
    && outs.slice(1).every((o) => o.scriptPublicKey === fromSpk)
    && ins.length >= 1 && ins.every((i) => i.utxo?.scriptPublicKey === fromSpk);
  if (!ok) throw nothing('The payment built for Kastle did not match the request.');
  const fee = ins.reduce((a, i) => a + BigInt(i.utxo?.amount ?? '0'), 0n) - outs.reduce((a, o) => a + BigInt(o.value ?? '0'), 0n);
  const { prepareSignRequest } = await import('../../../../packages/txbuilder/src/wallet/splice.ts');
  const req = prepareSignRequest(json, ins.map((_, index) => ({ index, kind: 'p2pk' as const, sighashType: 1 as const })), { networkId: pay.network });
  return { txJson: req.txJson, scripts: req.signInputs.map((s) => ({ inputIndex: s.index, signType: 'All' as const })), txid: req.txid, fee };
}

/** Pay with Kastle (the module comment). Returns the txid. */
export async function kastlePay(p: KastleProvider, pay: KastlePayment, deps: KastlePayDeps): Promise<string> {
  let utxos: KastleUtxo[] | 'too-many';
  try {
    utxos = await deps.utxos();
  } catch {
    throw nothing('The game server cannot list your Kastle wallet\'s coins right now, so the payment cannot be built. Try again in a moment.');
  }
  if (utxos === 'too-many') throw nothing('Your Kastle wallet holds more coins than the game can list. Compound them in Kastle first, then try again.');
  let sdk: PaySdk;
  try {
    sdk = await deps.sdk();
  } catch {
    throw nothing('The Kaspa library did not load. Check your connection and try again.');
  }
  const built = await buildKastlePayment(sdk, pay, utxos);
  // the wallet's network once more, just before its window: a payment is never signed for another network
  let net: string;
  try {
    net = String(await p.getNetwork());
  } catch (e) {
    throw kastleProblem(e, 'connect');
  }
  if (net !== pay.network) throw new WalletProblem('network', `Switch Kastle to ${pay.network === 'mainnet' ? 'Mainnet' : 'Testnet 10'} and try again.`);
  let answer: unknown;
  try {
    answer = await p.signAndBroadcastTx!(pay.network, built.txJson, built.scripts);
  } catch (e) {
    throw kastleProblem(e, 'send');
  }
  const txid = txidOf(answer);
  if (txid !== built.txid) {
    throw new WalletProblem('failed', `Kastle answered with transaction ${txid.slice(0, 12)}…, not the payment built here (${built.txid.slice(0, 12)}…).`);
  }
  return txid;
}

/** The Kaspa web SDK, loaded once (the same `@kassealhq/sdk/web` build the Shop contract loads). */
let webSdk: Promise<PaySdk> | null = null;
function loadWebSdk(): Promise<PaySdk> {
  webSdk ??= (async () => {
    const lib = await import('../../../../packages/txbuilder/src/sdk.ts');
    await lib.installWebSdk('testnet-10');
    return lib.sdk() as unknown as PaySdk;
  })();
  webSdk.catch(() => { webSdk = null; });
  return webSdk;
}

/** In the browser: the coins from `GET /play/deposit/wallet` for the session `token`, and the web SDK. */
export function webKastleDeps(token: string | null): KastlePayDeps {
  return {
    async utxos() {
      if (!token) throw new Error('not signed in');
      const { chainApi } = await import('./api.ts');
      const w = await chainApi.wallet(token);
      if (w.more) return 'too-many';
      if (!w.utxos) throw new Error('this game server does not list coins');
      return w.utxos.map((u) => ({ txid: u.txid, index: u.index, amount: BigInt(u.amount), daaScore: BigInt(u.daaScore) }));
    },
    sdk: loadWebSdk,
  };
}
