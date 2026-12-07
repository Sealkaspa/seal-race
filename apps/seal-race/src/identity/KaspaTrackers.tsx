/**
 * The two live trackers at the top of the Leaderboard (`GET /play/stats/kaspa`, refreshed every 30 s while open):
 * what the Shop raised for the Kaspa dollar (KSD) fund, and the network fees the game's transactions paid to Kaspa
 * miners. Frosted ice cards drawn with CSS and SVG only (no WebGL); the big numbers count up. KAS only: the game has
 * no KAS price source.
 */
import { useEffect, useRef, useState } from 'react';
import type { KaspaStatsWire } from '@kasseal/seal-race-net';
import { assetUrl } from '../render/assets';
import { playApi } from './api';
import './trackers.css';

/**
 * The official Kaspa Dollar logo. None is in the repo yet (supplied by the brand owner; logos are never drawn or
 * downloaded here): until then the card shows a plain "KSD" placeholder slot. To use the file, put it at
 * public/brand/ksd-logo.png and change this line to: const KSD_LOGO: string | null = assetUrl('brand/ksd-logo.png');
 */
export const KSD_LOGO: string | null = null;
const KASPA_LOGO = assetUrl('brand/kaspa-mark.png');
export const KSD_URL = 'https://kaspadollar.com/';
const SOMPI = 100_000_000;
const REFRESH_MS = 30_000;

const reduceMotion = (): boolean => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** KAS with sensible precision: 1,234 · 98.7 · 0.0421. */
export function fmtKas(kas: number): string {
  const digits = kas >= 1000 ? 0 : kas >= 100 ? 1 : kas >= 1 ? 2 : kas > 0 ? 4 : 0;
  return kas.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: digits });
}
const fmtInt = (n: number): string => Math.round(n).toLocaleString('en-US');

/** A number that counts up (ease-out, ~1.4 s) from where it was to `to`. */
function useCountUp(to: number): number {
  const [v, setV] = useState(0);
  const from = useRef(0);
  useEffect(() => {
    if (reduceMotion()) {
      from.current = to;
      setV(to);
      return;
    }
    const start = performance.now();
    const a = from.current;
    let raf = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - start) / 1400);
      const e = 1 - (1 - k) ** 3;
      const x = a + (to - a) * e;
      from.current = x;
      setV(x);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [to]);
  return v;
}

function useKaspaStats(): KaspaStatsWire | null {
  const [s, setS] = useState<KaspaStatsWire | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => playApi.kaspaStats().then((d) => { if (live) setS(d); }).catch(() => {});
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => { live = false; clearInterval(t); };
  }, []);
  return s;
}

/** Icicles along the card's top edge and a few snow sparkles (decoration only). */
function Frost() {
  return (
    <>
      <svg className="trk-icicles" viewBox="0 0 400 16" preserveAspectRatio="none" aria-hidden>
        <path d="M0 0H400V3C392 3 390 12 386 12C382 12 381 4 372 4C364 4 362 9 359 9C356 9 354 3 340 3C330 3 328 14 324 14C320 14 318 4 306 4C296 4 295 8 292 8C289 8 287 3 270 3C260 3 258 11 255 11C252 11 250 4 236 4C226 4 225 15 221 15C217 15 215 4 200 4C190 4 189 8 186 8C183 8 181 3 166 3C156 3 154 12 150 12C146 12 145 4 132 4C122 4 121 9 118 9C115 9 113 3 98 3C88 3 86 14 82 14C78 14 77 4 64 4C54 4 53 8 50 8C47 8 45 3 30 3C20 3 18 11 15 11C12 11 10 3 0 3Z" />
      </svg>
      <span className="trk-snow" aria-hidden />
      <span className="trk-sparkles" aria-hidden><i /><i /><i /><i /><i /></span>
    </>
  );
}

export function KaspaTrackers() {
  const s = useKaspaStats();
  const donated = useCountUp(s ? Number(BigInt(s.donatedSompi)) / SOMPI : 0);
  const miners = useCountUp(s ? Number(BigInt(s.minersSompi)) / SOMPI : 0);
  const txs = useCountUp(s?.txCount ?? 0);
  const testnet = s !== null && s.network !== 'mainnet';
  const since = s && s.since > 0 ? new Date(s.since).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : null;
  return (
    <section className="trk-row" aria-label="Kaspa totals">
      <a className="trk-card trk-ksd" href={KSD_URL} target="_blank" rel="noopener" title="Every confirmed Shop purchase since the Shop opened: each one paid the Kaspa dollar fund. Open kaspadollar.com">
        <Frost />
        <span className="trk-logo">
          {KSD_LOGO ? <img src={KSD_LOGO} alt="Kaspa Dollar" width={44} height={44} decoding="async" draggable={false} /> : <span className="trk-logo-slot" data-placeholder="ksd-logo" title="Logo placeholder">KSD</span>}
        </span>
        <span className="trk-text">
          <span className="trk-label">Raised for Kaspa Dollar</span>
          <span className="trk-big">{s ? fmtKas(donated) : '—'} <small>KAS</small></span>
          <span className="trk-sub">{s ? `from ${fmtInt(s.purchases)} Shop purchase${s.purchases === 1 ? '' : 's'}` : 'Loading…'}</span>
        </span>
        <span className="trk-go" aria-hidden>kaspadollar.com ↗</span>
      </a>
      <div className="trk-card trk-miners" title={since ? `Fees of the game's Kaspa transactions that landed, counted since ${since}` : undefined}>
        <Frost />
        <span className="trk-logo"><img src={KASPA_LOGO} alt="Kaspa" width={44} height={44} decoding="async" draggable={false} /></span>
        <span className="trk-text">
          <span className="trk-label">Paid to Kaspa miners</span>
          <span className="trk-big">{s ? fmtKas(miners) : '—'} <small>KAS</small></span>
          <span className="trk-sub">{s ? `across ${fmtInt(txs)} transaction${s.txCount === 1 ? '' : 's'}` : 'Loading…'}</span>
        </span>
      </div>
      {testnet && <span className="trk-net">Testnet totals</span>}
    </section>
  );
}
