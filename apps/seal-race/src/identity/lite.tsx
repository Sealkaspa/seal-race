/**
 * The only identity code in the game's first bundle: a few buttons and a tiny store. Free players pay nothing for the
 * wallet features: everything else (wallets, the Kaspa address codec, sign-in, shop, tips, the leaderboard and their
 * styles) is in `IdentityUi.tsx` and its imports, loaded with `import()` on the first click of Sign in, Locker,
 * Leaderboard or Tip, or in the lobby once a returning player has a saved session. Nothing here runs during a race.
 *
 * Without wallet features on the server (`/play/config` off or missing) the Locker tab stays "coming soon" and no
 * Sign in button shows.
 */
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { BADGES, shortAddress } from '@kasseal/seal-race-net';
import type { PlayConfigWire } from '@kasseal/seal-race-net';
import { statsUrl } from '../net/config';
import { useNet } from '../net';
import { useUi } from '../store';
import { assetUrl } from '../render/assets';
import './lite.css';

/** The full-screen Shop and Leaderboard pages (URL /shop and /leaderboard; the lobby stays connected underneath). */
export type IdPanel = 'shop' | 'board' | null;

export interface IdLiteState {
  /** null until /play/config answered. */
  config: PlayConfigWire | null;
  panel: IdPanel;
  /** The full identity module is loaded (its components then render). */
  loaded: boolean;
  /** A remembered session of this browser (before the full module loads). */
  saved: { address: string } | null;
}

export const useIdLite = create<IdLiteState>(() => ({ config: null, panel: null, loaded: false, saved: null }));

type Full = typeof import('./IdentityUi');
let full: Promise<Full> | null = null;

/** Load the full identity module (once). */
export function loadIdentity(): Promise<Full> {
  full ??= import('./IdentityUi').then((m) => {
    useIdLite.setState({ loaded: true });
    return m;
  });
  return full;
}

const sessionKey = (network: string): string => `sealrace.session.${network}`;

let started = false;
/** Ask the server once whether wallet features are on (one small GET in the lobby). */
function startLite(): void {
  if (started) return;
  started = true;
  const url = statsUrl().replace(/\/stats$/, '/play/config');
  fetch(url, { headers: { accept: 'application/json' }, credentials: 'omit' })
    .then((r) => (r.ok ? (r.json() as Promise<PlayConfigWire>) : null))
    .catch(() => null)
    .then((config) => {
      const c: PlayConfigWire = config?.enabled ? config : { enabled: false, network: '', profileBase: '', shopAddress: null, explorerTx: '' };
      let saved: { address: string } | null = null;
      if (c.enabled) {
        try {
          const raw = localStorage.getItem(sessionKey(c.network));
          const s = raw ? (JSON.parse(raw) as { address?: unknown; expiresMs?: unknown }) : null;
          if (s && typeof s.address === 'string' && typeof s.expiresMs === 'number' && s.expiresMs > Date.now()) saved = { address: s.address };
        } catch { /* none */ }
      }
      useIdLite.setState({ config: c, saved });
      // a /shop or /leaderboard link opens that page over the lobby (no history entry of its own)
      const linked = pageOfPath(location.pathname);
      if (linked && c.enabled) { useIdLite.setState({ panel: linked }); void loadIdentity().then((m) => m.initIdentity()); }
      else if (linked) history.replaceState(null, '', `/${location.search}${location.hash}`);
      // a returning signed-in player: load the rest while the lobby is idle, so the session rides on the socket
      if (saved) {
        const idle = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
        if (idle) idle(() => void loadIdentity().then((m) => m.initIdentity()), { timeout: 4000 });
        else setTimeout(() => void loadIdentity().then((m) => m.initIdentity()), 1500);
      }
    });
}

const LazyChip = lazy(() => loadIdentity().then((m) => ({ default: m.SignInChip })));
const LazyLayer = lazy(() => loadIdentity().then((m) => ({ default: m.IdentityLayer })));
const LazyResultsBoard = lazy(() => loadIdentity().then((m) => ({ default: m.ResultsBoard })));

/** The official Kaspa mark (the KAS icon the Kasseal app uses, public/brand/kaspa-mark.png, 128 px for sharp small sizes). */
const KASPA_MARK = assetUrl('brand/kaspa-mark.png');
export function KaspaMark() {
  return <img className="id-mark" src={KASPA_MARK} alt="" aria-hidden width={16} height={16} decoding="async" draggable={false} />;
}

/** The optional "Sign in" chip in the lobby header. */
export function SignInChip() {
  const cfg = useIdLite((s) => s.config);
  const loaded = useIdLite((s) => s.loaded);
  const saved = useIdLite((s) => s.saved);
  useEffect(startLite, []);
  if (!cfg?.enabled) return null;
  const plain = (
    <button type="button" className="id-chip" onMouseDown={(e) => e.preventDefault()} onClick={() => void loadIdentity().then((m) => { void m.initIdentity(); m.openSignIn(); })} title="Optional: show your Kaspa name and earn badges">
      <KaspaMark /> {saved ? shortAddress(saved.address) : 'Sign in'}
    </button>
  );
  return loaded ? <Suspense fallback={plain}><LazyChip /></Suspense> : plain;
}

// ------------------------------------------------------------------ pages (Shop and Leaderboard get their own pages)

const PAGE_PATH: Record<Exclude<IdPanel, null>, string> = { shop: '/shop', board: '/leaderboard' };
const pageOfPath = (path: string): IdPanel => (path === '/shop' ? 'shop' : path === '/leaderboard' ? 'board' : null);
let pushed = false;

/** Open a page: it gets its own URL (Back closes it) and loads the identity module. */
export function openPage(p: Exclude<IdPanel, null>): void {
  if (!useIdLite.getState().config?.enabled) return;
  const url = `${PAGE_PATH[p]}${location.search}${location.hash}`;
  if (useIdLite.getState().panel) history.replaceState({ sealPage: p }, '', url);
  else { history.pushState({ sealPage: p }, '', url); pushed = true; }
  useIdLite.setState({ panel: p });
  void loadIdentity().then((m) => m.initIdentity());
}

/** Back to the lobby (the browser's Back when this page pushed the entry, else the URL is reset). */
export function closePage(): void {
  if (!useIdLite.getState().panel) return;
  useIdLite.setState({ panel: null });
  if (pushed) { pushed = false; history.back(); }
  else if (pageOfPath(location.pathname)) history.replaceState(null, '', `/${location.search}${location.hash}`);
}

/** Something over the page answers Esc first (the sign-in modal closes, the name step stays); true when it did. */
let escFirst: (() => boolean) | null = null;
export function setPageEscape(f: (() => boolean) | null): void {
  escFirst = f;
}

/** Something over the page answers Enter (the Shop's purchase confirm: Buy); true when it did. */
let enterFirst: (() => boolean) | null = null;
export function setPageEnter(f: (() => boolean) | null): void {
  enterFirst = f;
}

let routed = false;
/** Browser Back/Forward, a /shop or /leaderboard link, Esc on a page, and leaving the lobby for a race. */
function startRouting(): void {
  if (routed) return;
  routed = true;
  addEventListener('popstate', () => {
    const p = pageOfPath(location.pathname);
    pushed = false;
    useIdLite.setState({ panel: p && useIdLite.getState().config?.enabled ? p : null });
    if (p) void loadIdentity().then((m) => m.initIdentity());
  });
  // on a page the lobby's keys (A/D, Enter for Quick Race, Esc for settings) must not fire behind it
  addEventListener('keydown', (e) => {
    if (!useIdLite.getState().panel) return;
    if (e.key === 'Escape') { e.preventDefault(); if (!escFirst?.()) closePage(); }
    if (e.key === 'Enter' && enterFirst?.()) e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
  // a race starting (or any screen change away from the lobby) closes the page
  useUi.subscribe((st, prev) => { if (st.screen !== prev.screen && st.screen !== 'lobby') closePage(); });
}

/** Shop and Leaderboard tabs (they replace "Locker · coming soon" when the server has wallet features). */
export function IdentityTabs() {
  const cfg = useIdLite((s) => s.config);
  const panel = useIdLite((s) => s.panel);
  useEffect(startRouting, []);
  if (!cfg?.enabled) return <button type="button" className="tab soon" disabled title="Coming soon">Shop <span className="soon-chip">Coming soon</span></button>;
  return (
    <>
      <button type="button" className={`tab ${panel === 'shop' ? 'active' : ''}`} onClick={() => openPage('shop')}>Shop</button>
      <button type="button" className={`tab ${panel === 'board' ? 'active' : ''}`} onClick={() => openPage('board')}>Leaderboard</button>
    </>
  );
}

/** Panels, the sign-in modal, the tip popover and toasts: only once the full module is loaded. */
export function IdentityLayer() {
  const loaded = useIdLite((s) => s.loaded);
  return (
    <>
      <BadgeUnlock />
      {loaded ? <Suspense fallback={null}><LazyLayer /></Suspense> : null}
    </>
  );
}

/** Open the Tip popover for a signed-in racer (loads the full module on the first press). */
export function openTip(to: string, name: string): void {
  void loadIdentity().then((m) => { void m.initIdentity(); m.openTip(to, name); });
}

export function profileUrl(address: string): string | null {
  const base = useIdLite.getState().config?.profileBase;
  return base ? `${base}/u/${address}` : null;
}

/**
 * A badge's image (icons): the 128 px file in lists and tags (shown at 40-48 px or smaller, so it stays
 * crisp on retina), its `-locked` version for a badge not yet earned, and the 512 px file in the unlock pop.
 */
export function badgeSrc(id: string, opts: { locked?: boolean; big?: boolean } = {}): string {
  return assetUrl(`ui/badges/${id}${opts.big ? '' : opts.locked ? '-locked-128' : '-128'}.png`);
}

export function BadgeIcon({ id, name, locked = false, className = 'id-badge' }: { id: string; name: string; locked?: boolean; className?: string }) {
  return <img className={className} src={badgeSrc(id, { locked })} alt={name} draggable={false} decoding="async" />;
}

export function Badges({ ids, big = false, max = 8 }: { ids: readonly string[]; big?: boolean; max?: number }) {
  if (ids.length === 0) return null;
  // the rarest first when there is no room for all
  const shown = BADGES.filter((b) => ids.includes(b.id)).reverse().slice(0, max).reverse();
  return (
    <span className={`id-badges ${big ? 'big' : ''}`}>
      {shown.map((b) => <span key={b.id} title={`${b.name}: ${b.text}`}><BadgeIcon id={b.id} name={b.name} /></span>)}
    </span>
  );
}

const SEEN_KEY = 'sealRace.badgesSeen';

/**
 * "Badge unlocked": when a badge the player had not seen before appears on their own room entry (the server recounts
 * badges after each race), its 512 px image pops in (scale 0.6 -> 1.1 -> 1.0 over 400 ms) with its name, then fades.
 * The badges a player already had when first seen in this browser are remembered without a pop.
 */
function BadgeUnlock() {
  const mine = useNet((s) => s.room?.players.find((p) => p.id === s.me?.id));
  const addr = mine?.addr;
  const badges = mine?.badges;
  const [queue, setQueue] = useState<string[]>([]);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!addr || !badges) return;
    const key = `${SEEN_KEY}.${addr}`;
    let seen: string[] | null = null;
    try { seen = JSON.parse(localStorage.getItem(key) ?? 'null') as string[] | null; } catch { seen = null; }
    const fresh = seen ? badges.filter((b) => !seen!.includes(b)) : [];
    try { localStorage.setItem(key, JSON.stringify([...new Set([...(seen ?? []), ...badges])])); } catch { /* private mode */ }
    if (fresh.length) setQueue((q) => [...q, ...fresh.filter((b) => !q.includes(b))]);
  }, [addr, badges]);
  const current = queue[0];
  useEffect(() => {
    if (!current) return;
    timer.current = window.setTimeout(() => setQueue((q) => q.slice(1)), 3200);
    return () => window.clearTimeout(timer.current);
  }, [current]);
  const def = BADGES.find((b) => b.id === current);
  if (!def) return null;
  return (
    <div className="id-badge-pop" role="status" key={def.id} onClick={() => setQueue((q) => q.slice(1))}>
      <img src={badgeSrc(def.id, { big: true })} alt="" draggable={false} />
      <div className="id-badge-pop-text"><small>Badge unlocked</small><b>{def.name}</b><span>{def.text}</span></div>
    </div>
  );
}

/** Extras on a lobby name tag of a signed-in player: a check, badges; on hover: badge names, profile, Tip. */
export function TagExtras({ id, you }: { id: string; you: boolean }) {
  const p = useNet((s) => s.room?.players.find((x) => x.id === id));
  const on = useIdLite((s) => s.config?.enabled === true);
  if (!on || !p?.addr) return null;
  const url = profileUrl(p.addr);
  const names = BADGES.filter((b) => p.badges?.includes(b.id)).map((b) => b.name).join(' · ');
  return (
    <>
      <span className="id-verified" title="Signed in with Kaspa">✓</span>
      <Badges ids={p.badges ?? []} max={3} />
      <span className="id-tag-hover">
        {names || 'Signed in with Kaspa'}
        {url && <a href={url} target="_blank" rel="noopener noreferrer">Profile ↗</a>}
        {!you && <button type="button" className="id-tip-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => openTip(p.addr!, p.name)}>Tip ◇</button>}
      </span>
    </>
  );
}

/** Results: tip the winner, when they signed in and are not you. */
export function TipWinner() {
  const winner = useNet((s) => s.results?.rows.find((r) => r.place === 1 && !r.isBot && !r.dnf));
  const myId = useNet((s) => s.me?.id);
  const on = useIdLite((s) => s.config?.enabled === true);
  // the results screen has no lobby layer: the tip popover and its toasts render here
  if (!on || !winner?.addr || winner.id === myId) return <IdentityLayer />;
  return (
    <div className="id-tip-winner">
      <button type="button" className="id-tip-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => openTip(winner.addr!, winner.name)}>Tip the winner, {winner.name} ◇</button>
      <IdentityLayer />
    </div>
  );
}

/** Results: the season leaderboard under the race ranking. Loads the identity module only when wallet features are on. */
export function ResultsBoard({ practice }: { practice: boolean }) {
  const on = useIdLite((s) => s.config?.enabled === true);
  if (!on) return null;
  return <Suspense fallback={null}><LazyResultsBoard practice={practice} /></Suspense>;
}
