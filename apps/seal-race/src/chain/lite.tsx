/**
 * The lobby's entry to Race on Kaspa and the wallet-required start: nothing renders and nothing loads unless one of
 * the switches (`flags.ts`) is on. With one on, `ChainUi.tsx` (and the identity module) load with the lobby.
 */
import { lazy, Suspense } from 'react';
import { FLAGS } from './flags';

const ANY = FLAGS.walletRequired || FLAGS.onChain || FLAGS.shopContract;

const LazyRoot = lazy(() => import('./ChainUi').then((m) => ({ default: m.KaspaRoot })));
const LazyChip = lazy(() => import('./ChainUi').then((m) => ({ default: m.DepositChip })));
const LazyStrip = lazy(() => import('./ChainUi').then((m) => ({ default: m.RoomChainStrip })));

/** The gate (until a wallet is signed in), the deposit card and the fake wallet's window. */
export function KaspaLayer() {
  if (!ANY) return null;
  return <Suspense fallback={FLAGS.walletRequired ? <div className="kg-gate kg-veil" aria-hidden /> : null}><LazyRoot /></Suspense>;
}

/** The header's deposit chip. */
export function KaspaDepositChip() {
  return FLAGS.onChain ? <Suspense fallback={null}><LazyChip /></Suspense> : null;
}

/** "Top up to race" in a room. */
export function KaspaRoomStrip() {
  return FLAGS.onChain ? <Suspense fallback={null}><LazyStrip /></Suspense> : null;
}
