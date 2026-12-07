// weak-hardware emulation (?rafhz=30: a 30 Hz display) must replace requestAnimationFrame before anything uses it
import { installRafShim, perfsim } from './render/fx/perfsim';
installRafShim(perfsim.rafHz);
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';
import { devFakeWalletWanted } from './chain/flags';
import { GpuGate, checkGpu } from './ui/GpuGate';

// service worker (production only): cache-first for the hashed /assets/ files (vite.config.ts `serviceWorker`)
if (import.meta.env.PROD && 'serviceWorker' in navigator && !new URLSearchParams(location.search).has('nosw')) {
  addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`, { scope: import.meta.env.BASE_URL, updateViaCache: 'none' }).catch(() => {});
  });
}

// dev only (?fakewallet=1): a stand-in browser wallet with a throwaway testnet key, to try the wallet-required start
if (import.meta.env.DEV && devFakeWalletWanted()) void import('./chain/devWallet').then((m) => m.installDevWallet());

// dev only: the cosmetics Fit Lab (/fitlab)
if (import.meta.env.DEV && location.pathname === '/fitlab') {
  void import('./fitlab/FitLab').then(({ FitLab }) => createRoot(document.getElementById('root')!).render(<FitLab />));
} else {
  // no WebGL2, or a software renderer: a clear message before the game (and its race code) starts
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <GpuGate verdict={checkGpu()}>
        <App />
      </GpuGate>
    </StrictMode>,
  );
}
