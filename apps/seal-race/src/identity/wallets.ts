/**
 * The two wallets Kasseal launched with: KasWare (`window.kasware`) and the Kaspire extension
 * (`window.kaspire`). Only what Seal Race needs: connect, sign the play challenge, and send KAS from the player's
 * wallet (shop and tips). The wallet builds, signs and broadcasts its own payments; the game never holds a key and
 * never routes KAS.
 *
 * Request shapes, as Kasseal's own wallet adapters make them:
 *   KasWare  requestAccounts() -> string[]; getNetwork() -> 'kaspa_mainnet' | 'kaspa_testnet_10' …;
 *            getPublicKey() -> hex (33-byte compressed or 32-byte x-only); signMessage(text, { type: 'schnorr' }) -> hex
 *   Kaspire  request({ method: 'requestAccounts' }) -> string[]; request({ method: 'getNetwork' }) -> 'mainnet' | 'testnet-10';
 *            request({ method: 'signMessage', params: { message, address } }) -> { signature, … }
 * Payments, from each wallet's own documentation (checked):
 *   KasWare  sendKaspa(toAddress, sompi, options?) -> the broadcast transaction as a JSON string (`id` is the txid)
 *            (docs.kasware.xyz, kaspa-transaction)
 *   Kaspire  request({ method: 'sendKaspa', params: { from, to, amountSompi: '<decimal>' } }) -> the txid
 *            (kaspire.kaslab.space/developers/extension)
 */
import { mismatchOf, setMismatch, walletBlocked } from './walletWatch';
import { addressPrefixOf, decodeAddress, kaspaMessageSignature, xOnlyKeyOfAddress } from './kaspa';

export type WalletId = 'kasware' | 'kaspire';

export interface WalletAccount {
  wallet: WalletId;
  address: string;
}

/** Why a wallet step did not go through; the modal words it. */
export class WalletProblem extends Error {
  readonly kind: 'missing' | 'rejected' | 'network' | 'account' | 'failed';
  constructor(kind: WalletProblem['kind'], message: string) {
    super(message);
    this.kind = kind;
  }
}

interface KasWareProvider {
  requestAccounts(): Promise<unknown>;
  getNetwork(): Promise<unknown>;
  getPublicKey(): Promise<unknown>;
  signMessage?(text: string, params?: { type?: 'schnorr' }): Promise<unknown>;
  sendKaspa?(to: string, sompi: number, options?: { priorityFee?: number; payload?: string }): Promise<unknown>;
  /** The connected accounts, no window (KasWare's docs: getAccounts; events accountsChanged / networkChanged). */
  getAccounts?(): Promise<unknown>;
  on?(event: string, cb: (v: unknown) => void): void;
  removeListener?(event: string, cb: (v: unknown) => void): void;
}
interface KaspireProvider {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
  on?(event: string, cb: (v: unknown) => void): void;
  removeListener?(event: string, cb: (v: unknown) => void): void;
}

const KASWARE_NETWORKS: Record<string, string> = { kaspa_mainnet: 'mainnet', kaspa_testnet_10: 'testnet-10', kaspa_testnet_11: 'testnet-11', kaspa_testnet_12: 'testnet-12', kaspa_devnet: 'devnet' };

function kasware(): KasWareProvider | undefined {
  const p = (globalThis as { kasware?: unknown }).kasware;
  return p !== null && typeof p === 'object' && typeof (p as { requestAccounts?: unknown }).requestAccounts === 'function' ? (p as KasWareProvider) : undefined;
}
function kaspire(): KaspireProvider | undefined {
  const p = (globalThis as { kaspire?: unknown }).kaspire;
  return p !== null && typeof p === 'object' && typeof (p as { request?: unknown }).request === 'function' ? (p as KaspireProvider) : undefined;
}

/** The wallets installed in this browser. */
export function installedWallets(): WalletId[] {
  const out: WalletId[] = [];
  if (kasware()) out.push('kasware');
  if (kaspire()) out.push('kaspire');
  return out;
}

export const WALLET_LABEL: Record<WalletId, string> = { kasware: 'KasWare', kaspire: 'Kaspire' };

async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    const err = e as { code?: unknown; message?: unknown };
    const msg = typeof err?.message === 'string' ? err.message : String(e);
    if (err?.code === 4001 || /reject|denied|cancel/i.test(msg)) throw new WalletProblem('rejected', 'You closed the wallet window.');
    // KIP-9: the wallet's coins would leave a change too small for Kaspa (the tab checks before; this is the wallet's word)
    if (/storage mass/i.test(msg)) throw new WalletProblem('failed', 'Your wallet could not build this payment: its coins would leave a change too small for Kaspa (storage mass). Try a slightly different amount, or compound your UTXOs in the wallet. Nothing was sent.');
    throw new WalletProblem('failed', msg);
  }
}

function firstAccount(v: unknown): string {
  const a = Array.isArray(v) ? v[0] : typeof v === 'string' ? v : undefined;
  if (typeof a !== 'string' || a === '') throw new WalletProblem('account', 'The wallet returned no account.');
  return a;
}

function checkAccount(address: string, network: string): void {
  let ok = false;
  try {
    const a = decodeAddress(address);
    ok = a.prefix === addressPrefixOf(network) && a.version === 0;
  } catch {
    ok = false;
  }
  if (!ok) throw new WalletProblem('account', 'Use a standard (Schnorr) account of this network in your wallet.');
}

const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** Connect (one approval window the first time) and check the network and the account's key. */
export async function connectWallet(id: WalletId, network: string): Promise<WalletAccount> {
  if (id === 'kasware') {
    const p = kasware();
    if (!p) throw new WalletProblem('missing', 'KasWare is not installed.');
    const address = firstAccount(await call(() => p.requestAccounts()));
    const net = KASWARE_NETWORKS[String(await call(() => p.getNetwork()))];
    if (net !== network) throw new WalletProblem('network', `Switch KasWare to ${network === 'mainnet' ? 'Mainnet' : 'Testnet 10'} and try again.`);
    checkAccount(address, network);
    const reported = String(await call(() => p.getPublicKey())).toLowerCase().replace(/^0x/, '');
    const key = /^[0-9a-f]{64}$/.test(reported) ? reported : /^0[23][0-9a-f]{64}$/.test(reported) ? reported.slice(2) : '';
    if (key !== hexOf(xOnlyKeyOfAddress(address))) throw new WalletProblem('account', "The wallet's key does not match its address.");
    return { wallet: id, address };
  }
  const p = kaspire();
  if (!p) throw new WalletProblem('missing', 'Kaspire is not installed.');
  const address = firstAccount(await call(() => p.request({ method: 'requestAccounts' })));
  const net = String(await call(() => p.request({ method: 'getNetwork' })));
  if (net !== network) throw new WalletProblem('network', `Switch Kaspire to ${network === 'mainnet' ? 'Mainnet' : 'Testnet 10'} and try again.`);
  checkAccount(address, network);
  return { wallet: id, address };
}

/** Sign the play challenge: one approval window; a 64-byte Schnorr signature (hex). */
export async function signWithWallet(acct: WalletAccount, message: string): Promise<string> {
  if (acct.wallet === 'kasware') {
    const p = kasware();
    if (!p?.signMessage) throw new WalletProblem('missing', 'This KasWare cannot sign messages. Update it and try again.');
    return kaspaMessageSignature('kasware', await call(() => p.signMessage!(message, { type: 'schnorr' })));
  }
  const p = kaspire();
  if (!p) throw new WalletProblem('missing', 'Kaspire is not installed.');
  const r = await call(() => p.request({ method: 'signMessage', params: { message, address: acct.address } }));
  return kaspaMessageSignature('kaspire', typeof r === 'object' && r !== null ? (r as { signature?: unknown }).signature : r);
}

/** The txid in a wallet's answer to a payment (a txid, a transaction JSON string, or an object with an id). */
export function txidOf(answer: unknown): string {
  let v: unknown = answer;
  if (typeof v === 'string' && /^[0-9a-f]{64}$/i.test(v.trim())) return v.trim().toLowerCase();
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { /* not JSON */ }
  }
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    for (const k of ['id', 'txid', 'transactionId', 'txId']) {
      const x = o[k];
      if (typeof x === 'string' && /^[0-9a-f]{64}$/i.test(x)) return x.toLowerCase();
    }
  }
  throw new WalletProblem('failed', 'The wallet did not return a transaction id.');
}

/**
 * Pay `sompi` from the connected wallet to `to`: the wallet shows its own confirm screen, builds, signs and broadcasts.
 * Returns the txid.
 */
export async function payWithWallet(acct: WalletAccount, to: string, sompi: bigint): Promise<string> {
  if (acct.wallet === 'kasware') {
    const p = kasware();
    if (!p?.sendKaspa) throw new WalletProblem('missing', 'This KasWare cannot send from a page. Update it and try again.');
    return txidOf(await call(() => p.sendKaspa!(to, Number(sompi))));
  }
  const p = kaspire();
  if (!p) throw new WalletProblem('missing', 'Kaspire is not installed.');
  return txidOf(await call(() => p.request({ method: 'sendKaspa', params: { from: acct.address, to, amountSompi: sompi.toString() } })));
}

// ------------------------------------------------------------------ a wallet switch while signed in (walletWatch.ts)

/** What the wallet is on now, without opening a window: KasWare's getAccounts / getNetwork; Kaspire's getNetwork only. */
export async function readWallet(id: WalletId): Promise<{ address: string | null; network: string | null }> {
  const first = (v: unknown): string | null => (Array.isArray(v) && typeof v[0] === 'string' && v[0] ? v[0] : null);
  try {
    if (id === 'kasware') {
      const p = kasware();
      if (!p) return { address: null, network: null };
      const address = p.getAccounts ? first(await p.getAccounts()) : null;
      const raw = String(await p.getNetwork());
      const network = KASWARE_NETWORKS[raw] ?? raw;
      return { address, network };
    }
    const p = kaspire();
    if (!p) return { address: null, network: null };
    return { address: null, network: String(await p.request({ method: 'getNetwork' })) };
  } catch {
    return { address: null, network: null }; // a locked wallet, a wallet that does not answer: nothing known
  }
}

/**
 * Follow the wallet of a session: its account and network events (when the wallet has them), and a look whenever the
 * tab comes back into focus. `seen` gets what the wallet is on (unknown parts null). Returns the stop function.
 */
export function watchWallet(id: WalletId, seen: (s: { address: string | null; network: string | null }) => void): () => void {
  const p: { on?: KasWareProvider['on']; removeListener?: KasWareProvider['removeListener'] } | undefined = id === 'kasware' ? kasware() : kaspire();
  let live = true;
  const look = () => { void readWallet(id).then((s) => { if (live) seen(s); }); };
  const onAccounts = (v: unknown) => {
    const a = Array.isArray(v) && typeof v[0] === 'string' && v[0] ? v[0] : null;
    if (a) seen({ address: a, network: null });
    look();
  };
  const onNetwork = (v: unknown) => {
    const n = typeof v === 'string' ? KASWARE_NETWORKS[v] ?? v : null;
    seen({ address: null, network: n });
    look();
  };
  try { p?.on?.('accountsChanged', onAccounts); p?.on?.('networkChanged', onNetwork); } catch { /* no events: focus only */ }
  const onFocus = () => { if (document.visibilityState !== 'hidden') look(); };
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onFocus);
  look();
  return () => {
    live = false;
    try { p?.removeListener?.('accountsChanged', onAccounts); p?.removeListener?.('networkChanged', onNetwork); } catch { /* none */ }
    window.removeEventListener('focus', onFocus);
    document.removeEventListener('visibilitychange', onFocus);
  };
}

/**
 * Before a signature or a payment: look at the wallet again (no window) and refuse when it is on another account or
 * network than the session (the overlay then shows). Throws a WalletProblem; resolves when it matches or is unknown.
 */
export async function confirmWallet(id: WalletId, signedAs: string, network: string): Promise<void> {
  const m = mismatchOf(signedAs, network, await readWallet(id));
  if (m) setMismatch(m);
  if (m || walletBlocked()) throw new WalletProblem(m?.kind === 'network' ? 'network' : 'account', 'Your wallet is on another account or network than this session. Nothing was signed.');
}
