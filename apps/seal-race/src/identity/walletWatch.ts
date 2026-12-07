/**
 * The wallet changed under a signed-in session: the account switched inside KasWare or Kaspire, or the wallet left the
 * game's network. Until it is back (or the player signs out), nothing is signed or recorded: no race, emote, chat line,
 * shop purchase, tip, deposit or withdraw (chain/state.ts spendBlock, identity/store.ts payingAccount, chain/store.ts).
 *
 * The light part (zustand and words only, first bundle): `useWalletWatch` holds the mismatch, `mismatchOf` decides it.
 * The watching itself (the wallets' events, a look on focus and before each signature) is `watchWallet` in wallets.ts.
 */
import { create } from 'zustand';

export type WalletMismatch =
  | { kind: 'account'; now: string; signedAs: string }
  | { kind: 'network'; now: string; want: string; signedAs: string };

export const useWalletWatch = create<{ mismatch: WalletMismatch | null }>(() => ({ mismatch: null }));

/** Is the wallet on another account or network than the session's? (Nothing known yet: no.) */
export function mismatchOf(signedAs: string, want: string, seen: { address?: string | null; network?: string | null }): WalletMismatch | null {
  if (seen.network && seen.network !== want) return { kind: 'network', now: seen.network, want, signedAs };
  if (seen.address && seen.address !== signedAs) return { kind: 'account', now: seen.address, signedAs };
  return null;
}

export function setMismatch(m: WalletMismatch | null): void {
  const cur = useWalletWatch.getState().mismatch;
  if (cur === m || (cur && m && cur.kind === m.kind && cur.now === m.now && cur.signedAs === m.signedAs)) return;
  useWalletWatch.setState({ mismatch: m });
}

/** True while the wallet does not match the session: nothing may be signed or recorded. */
export const walletBlocked = (): boolean => useWalletWatch.getState().mismatch !== null;

/** "qr7x…k3zx" (the prefix dropped). */
export function shortAddr(a: string): string {
  const s = a.includes(':') ? a.slice(a.indexOf(':') + 1) : a;
  return s.length > 12 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s;
}

export const networkLabel = (n: string): string => (n === 'mainnet' ? 'Mainnet' : n === 'testnet-10' ? 'Testnet 10' : n);

/** The overlay's words. */
export function mismatchText(m: WalletMismatch): { title: string; body: string } {
  if (m.kind === 'network') {
    return {
      title: `Switch your wallet back to ${networkLabel(m.want)}`,
      body: `Your wallet switched to ${networkLabel(m.now)}. This session is signed in on ${networkLabel(m.want)} as ${shortAddr(m.signedAs)}. Nothing is signed or recorded until it is back.`,
    };
  }
  return {
    title: 'Your wallet switched accounts',
    body: `Your wallet switched to ${shortAddr(m.now)}. This session is signed in as ${shortAddr(m.signedAs)}. Switch back to that wallet, or sign out and connect the new one.`,
  };
}
