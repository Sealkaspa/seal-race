/**
 * The switches of Race on Kaspa and the Shop contract on the client. Every switch is off by default, so a build
 * without them is the practice and multiplayer game only. Build-time `VITE_` variables:
 *
 *   VITE_SEAL_RACE_WALLET_REQUIRED=1   Connect wallet → sign in → name → lobby; no guest play, no offline
 *   VITE_SEAL_RACE_ON_CHAIN=1          deposit card, session key, move batches, chat records, Top up / Withdraw
 *   VITE_SEAL_RACE_SHOP_CONTRACT=1     the Shop buys through the Shop / Locker contracts
 *
 * Without a game server on chain (client-only development) the switches run against an in-page fake chain
 * (`fakeChain.ts`): every transaction goes to that fake and every wallet approval is the fake wallet's prompt; nothing
 * is ever signed by a real wallet, paid or broadcast.
 *
 * In the dev server only, `?kaspa=gate,chain,shop` (or `all`, or `off`) overrides them for this tab, and
 * `?fakewallet=1` adds a stand-in browser wallet with a throwaway key (no funds anywhere) so the sign-in can be tried
 * without an extension.
 */

// (import.meta.env is undefined under the node test runner)
const env = (import.meta.env ?? {}) as Record<string, string | boolean | undefined>;
const truthy = (v: unknown): boolean => v === true || v === '1' || v === 'true' || v === 'on';
const DEV = env.DEV === true;

function devChoice(): Set<string> | null {
  if (!DEV || typeof location === 'undefined') return null;
  let v = new URLSearchParams(location.search).get('kaspa');
  try {
    if (v !== null) sessionStorage.setItem('sealrace.dev.kaspa', v);
    else v = sessionStorage.getItem('sealrace.dev.kaspa');
  } catch { /* private mode */ }
  if (v === null) return null;
  const parts = v.split(',').map((x) => x.trim());
  return new Set(parts.includes('all') ? ['gate', 'chain', 'shop'] : parts.filter((x) => x !== 'off'));
}

const dev = devChoice();

export interface KaspaFlags {
  /** A wallet is required to play. */
  walletRequired: boolean;
  /** Races and chat on Kaspa (a fake chain in client-only development). */
  onChain: boolean;
  /** The Shop buys through the contract (a fake chain in client-only development). */
  shopContract: boolean;
}

export const FLAGS: Readonly<KaspaFlags> = Object.freeze({
  walletRequired: dev ? dev.has('gate') : truthy(env.VITE_SEAL_RACE_WALLET_REQUIRED),
  onChain: dev ? dev.has('chain') : truthy(env.VITE_SEAL_RACE_ON_CHAIN),
  shopContract: dev ? dev.has('shop') : truthy(env.VITE_SEAL_RACE_SHOP_CONTRACT),
});

/** The dev server's stand-in wallet (`?fakewallet=1`), never in a build. */
export function devFakeWalletWanted(): boolean {
  if (!DEV || typeof location === 'undefined') return false;
  let v = new URLSearchParams(location.search).get('fakewallet');
  try {
    if (v !== null) sessionStorage.setItem('sealrace.dev.fakewallet', v);
    else v = sessionStorage.getItem('sealrace.dev.fakewallet');
  } catch { /* private mode */ }
  return v === '1';
}

/** Fake-chain knobs from the URL in dev (`?fakenode=slow|down`). */
export function devFakeNode(): string | null {
  if (!DEV || typeof location === 'undefined') return null;
  return new URLSearchParams(location.search).get('fakenode');
}
