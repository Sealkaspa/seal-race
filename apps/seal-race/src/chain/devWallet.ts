/**
 * Dev server only (`?fakewallet=1`): a stand-in for the KasWare extension so the wallet-required start can be tried
 * and screenshotted without one. It holds a throwaway testnet-10 key made in this browser (no funds anywhere, never
 * a real wallet's key), answers connect and the sign-in message with a real Kaspa message signature (the game server
 * checks it), and refuses to send anything. Never in a build: `main.tsx` imports it only when `import.meta.env.DEV`.
 */
import { encodeAddress } from '../../../../packages/txbuilder/src/wallet/address.ts';
import { fromHex, newSecretKey, signKaspaMessage, toHex, xOnlyPublicKey } from './crypto.ts';

const KEY = 'sealrace.dev.fakewallet.sk';

export function installDevWallet(): void {
  if ((globalThis as { kasware?: unknown }).kasware) return;
  let sk: Uint8Array;
  try {
    const saved = localStorage.getItem(KEY);
    sk = saved ? fromHex(saved) : newSecretKey();
    if (!saved) localStorage.setItem(KEY, toHex(sk));
  } catch {
    sk = newSecretKey();
  }
  const pk = xOnlyPublicKey(sk);
  const address = encodeAddress('kaspatest', 0, pk);
  // what the stand-in is "switched to" (the wallet-switch overlay's test: `__devSwitchAccount` / `__devSwitchNetwork`)
  let current = address;
  let network = 'kaspa_testnet_10';
  const subs = new Map<string, Set<(v: unknown) => void>>();
  const emit = (ev: string, v: unknown) => { for (const cb of subs.get(ev) ?? []) cb(v); };
  (globalThis as { kasware?: unknown }).kasware = {
    requestAccounts: async () => [current],
    getAccounts: async () => [current],
    getNetwork: async () => network,
    on: (ev: string, cb: (v: unknown) => void) => { if (!subs.has(ev)) subs.set(ev, new Set()); subs.get(ev)!.add(cb); },
    removeListener: (ev: string, cb: (v: unknown) => void) => { subs.get(ev)?.delete(cb); },
    /** Dev: switch the account (another throwaway address; nothing to sign with), or back with no argument. */
    __devSwitchAccount: (to?: string) => { current = to ?? address; emit('accountsChanged', [current]); return current; },
    __devSwitchNetwork: (to = 'kaspa_testnet_10') => { network = to; emit('networkChanged', network); },
    getPublicKey: async () => toHex(pk),
    signMessage: async (text: string) => signKaspaMessage(sk, text),
    sendKaspa: async () => { throw new Error('The dev stand-in wallet sends nothing.'); },
    __devStandIn: true,
  };
}

/**
 * The stand-in wallet's throwaway key, for its test signing of the fake chains' transactions (the deposit funding,
 * "Get it back now", a shop purchase). Null without the stand-in (a real extension signs its own).
 */
export function devWalletSecret(): Uint8Array | null {
  const w = (globalThis as { kasware?: { __devStandIn?: boolean } }).kasware;
  if (!w?.__devStandIn) return null;
  try {
    const saved = localStorage.getItem(KEY);
    return saved ? fromHex(saved) : null;
  } catch {
    return null;
  }
}
