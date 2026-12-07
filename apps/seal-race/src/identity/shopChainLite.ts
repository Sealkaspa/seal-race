/**
 * The Shop contract's hooks into the Shop page without its code: with `VITE_SEAL_RACE_SHOP_CONTRACT` off they
 * return nothing and load nothing; on, they load `shopChain.ts` (and the chain code) on the Shop's first render.
 */
import { createElement, lazy, Suspense, useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import { FLAGS } from '../chain/flags';
import { useIdentity } from './store';

/** The Locker's items read from the chain, and a saved purchase resumed (switch off: none). */
export function useChainOwned(): string[] {
  const [owned, setOwned] = useState<string[]>([]);
  const address = useIdentity((s) => s.session?.address ?? null);
  useEffect(() => {
    if (!FLAGS.shopContract || !address) { setOwned([]); return undefined; }
    let live = true;
    let unsub: (() => void) | null = null;
    void import('./shopChain').then((m) => {
      if (!live) return;
      m.refreshLocker();
      setOwned(m.useShopChain.getState().owned);
      unsub = m.useShopChain.subscribe((s) => setOwned(s.owned));
      void m.resumeSaved();
    });
    return () => { live = false; unsub?.(); };
  }, [address]);
  return owned;
}

const LazyLocker = lazy(() => import('./ShopChainUi').then((m) => ({ default: m.LockerCard })));
const LazyConfirm = lazy(() => import('./ShopChainUi').then((m) => ({ default: m.ShopConfirm })));

export function LockerCard(): ReactElement | null {
  return FLAGS.shopContract ? createElement(Suspense, { fallback: null }, createElement(LazyLocker)) : null;
}
export function ShopConfirm(): ReactElement | null {
  return FLAGS.shopContract ? createElement(Suspense, { fallback: null }, createElement(LazyConfirm)) : null;
}
