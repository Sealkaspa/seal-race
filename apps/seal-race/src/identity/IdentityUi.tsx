/**
 * The identity UI, mounted by the lobby: the "Sign in" chip, the Shop and Leaderboard pages, the sign-in
 * modal (with the "get a wallet in 1 minute" guide when there is none), badges and Tip on name tags, "Tip the
 * winner" on the results, and small toasts. Nothing renders while the server has no wallet features.
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { BADGES, bundlePriceKas, DEFAULT_LOADOUT, LOADOUT_OPTIONS, ownedItemIds, SHOP_ITEMS, shortAddress, TIP_PRESETS_KAS } from '@kasseal/seal-race-net';
import type { LeaderboardBy, LeaderboardRowWire, LeaderboardWire, ShopBundle, ShopItem } from '@kasseal/seal-race-net';
import { setMyLoadout, submitName, useLobby } from '../lobby/store';
import { bodyHex, cleanName, NAME_MAX, NAME_MIN, nameOk, PICKABLE_COLORS } from '../lobby/types';
import { playApi } from './api';
import { KASPIRE_HOME_URL, KASPIRE_INSTALL_URL, KASTLE_HOME_URL, KASTLE_INSTALL_URL, KASWARE_HOME_URL, KASWARE_INSTALL_URL } from './kaspa';
import { BadgeIcon, Badges, closePage, KaspaMark, openPage, profileUrl, setPageEscape, useIdLite } from './lite';
import { useNet } from '../net';
import { ShopPreview } from './ShopPreview';
import { KaspaTrackers, KSD_LOGO, KSD_URL } from './KaspaTrackers';
import { GALAXY_HEX } from '../render/seal/rig';
import { bundleOnSale, buy, clearFlash, closeModal, needSession, onSale, onSignInAfter, openSignIn, openSignInFor, refreshMe, setAdult, shopBundlesShowcase, shopItems, shopShowcase, signIn, signOut, tip, useIdentity } from './store';
import { installedWallets, WALLET_IDS, WALLET_LABEL } from './wallets';
import type { WalletId } from './wallets';
import './identity.css';
import { FLAGS } from '../chain/flags'; // Race on Kaspa switches (off: as before)
import { LockerCard, ShopConfirm, useChainOwned } from './shopChainLite'; // (the contract code loads only with the switch on)
import { openShare } from '../share/store'; // SHARE

export { initIdentity, openSignIn, openTip } from './store';
import { initIdentity } from './store';

// ------------------------------------------------------------------ header chip

export function SignInChip() {
  const cfg = useIdLite((s) => s.config);
  const session = useIdentity((s) => s.session);
  const me = useIdentity((s) => s.me);
  const [open, setOpen] = useState(false);
  if (!cfg?.enabled) return null;
  if (!session) {
    return (
      <button type="button" className="id-chip" onMouseDown={(e) => e.preventDefault()} onClick={openSignIn} title="Optional: show your Kaspa name and earn badges">
        <KaspaMark /> Sign in
      </button>
    );
  }
  const url = profileUrl(session.address);
  return (
    <div className="id-chip-wrap">
      <button type="button" className="id-chip on" onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen(!open)} aria-expanded={open}>
        <KaspaMark /> <span className="id-chip-name">{me?.name ?? shortAddress(session.address)}</span>
        {me && me.badges.length > 0 && <span className="id-chip-count">{me.badges.length}</span>}
      </button>
      {open && (
        <div className="id-menu glass" onMouseLeave={() => setOpen(false)}>
          <div className="id-menu-addr" title={session.address}>{shortAddress(session.address)}</div>
          {me && <Badges ids={me.badges} big />}
          {url && <a className="id-menu-item" href={url} target="_blank" rel="noopener noreferrer">Kasseal profile ↗</a>}
          <button type="button" className="id-menu-item" onClick={() => { setOpen(false); signOut(); }}>Sign out</button>
        </div>
      )}
    </div>
  );
}

export { KaspaMark }; // the official Kaspa mark (lite.tsx)

// ------------------------------------------------------------------ layer: modal, panels, toasts

export function IdentityLayer() {
  const panel = useIdLite((s) => s.panel);
  const modal = useIdentity((s) => s.modal);
  const tipFor = useIdentity((s) => s.tipFor);
  const naming = useNameStep();
  // the sign-in and the name step mount on the page's top level (over the Shop and Leaderboard pages and the lobby
  // alike), so the player signs in where they are
  return (
    <>
      {panel === 'shop' && <ShopPage />}
      {panel === 'board' && <LeaderboardPage />}
      {modal === 'signin' && createPortal(<SignInModal />, document.body)}
      {modal === null && naming && createPortal(<PageNameStep />, document.body)}
      {tipFor && <TipPop to={tipFor.to} name={tipFor.name} />}
      <IdToasts />
    </>
  );
}

/**
 * With the wallet-required switch on, a sign-in is followed by the name step (wallet, name, lobby). The lobby's
 * name box sits under a page, so on the Shop or Leaderboard the same step shows here, over the page.
 */
function useNameStep(): boolean {
  const panel = useIdLite((s) => s.panel);
  const session = useIdentity((s) => s.session);
  const ask = useLobby((s) => s.nameAsk);
  return FLAGS.walletRequired && panel !== null && session !== null && ask?.mode === 'host';
}

function PageNameStep() {
  const [name, setName] = useState(() => {
    try { return localStorage.getItem('sealRace.name') ?? ''; } catch { return ''; }
  });
  const input = useRef<HTMLInputElement>(null);
  // after the lobby's own (hidden) name box has taken the focus
  useEffect(() => { const t = setTimeout(() => input.current?.focus(), 150); return () => clearTimeout(t); }, []);
  const clean = cleanName(name);
  const ok = nameOk(clean);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (ok) submitName(clean);
  };
  return (
    <div className="lobby-modal-wrap id-modal-wrap id-top">
      <form className="glass lobby-modal name-modal id-name-step" onSubmit={submit} aria-label="Choose a name">
        <ol className="kg-steps" aria-label="Three steps">
          <li><b>1</b> Connect wallet</li>
          <li className="on"><b>2</b> Choose a name</li>
          <li><b>3</b> Race</li>
        </ol>
        <h2>What should we call you?</h2>
        <p className="modal-sub">Shown above your seal. {NAME_MIN}–{NAME_MAX} characters. Your wallet is connected: this is the name others see in the room.</p>
        <input ref={input} className="name-input" value={name} maxLength={NAME_MAX + 4} placeholder="e.g. Flipper" onChange={(e) => setName(e.target.value)}
          aria-label="Display name" autoComplete="nickname" spellCheck={false} />
        <div className={`name-rule ${clean.length === 0 ? '' : ok ? 'ok' : 'bad'}`}>
          {clean.length === 0 ? `${NAME_MIN}–${NAME_MAX} characters` : ok ? 'Looks good' : clean.length < NAME_MIN ? `At least ${NAME_MIN} characters` : 'Letters, numbers, space, - _ . only'}
        </div>
        <div className="modal-actions">
          <button type="submit" className="btn primary" disabled={!ok}>Continue <span className="cap wide">Enter</span></button>
        </div>
      </form>
    </div>
  );
}

/** The Shop contract's module, once a Buy has loaded it (its confirm sheet answers Esc before the page does). */
let shopChainMod: typeof import('./shopChain') | null = null;

// Esc on a page: the sign-in modal closes (the page stays), the name step stays, the purchase confirm closes
setPageEscape(() => {
  const st = useIdentity.getState();
  if (st.modal) { closeModal(); return true; }
  const ask = useLobby.getState().nameAsk;
  if (FLAGS.walletRequired && st.session && ask?.mode === 'host') return true;
  if (shopChainMod?.useShopChain.getState().confirm) { shopChainMod.closeConfirm(); return true; }
  if (st.tipFor) { useIdentity.setState({ tipFor: null }); return true; }
  return false;
});

/** Tip presets: from the player's wallet straight to the racer (nothing passes through Kasseal). */
function TipPop({ to, name }: { to: string; name: string }) {
  const close = () => useIdentity.setState({ tipFor: null });
  return (
    <div className="lobby-modal-wrap id-modal-wrap" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="glass id-modal id-tip-modal" role="dialog" aria-label={`Tip ${name}`}>
        <div className="eyebrow">Tip {name}</div>
        <div className="id-tip-row">
          {TIP_PRESETS_KAS.map((k) => (
            <button key={k} type="button" className="btn primary" onClick={() => { close(); void tip(to, name, k); }}>{k} KAS</button>
          ))}
        </div>
        <p className="id-fine">From your wallet straight to {name} ({shortAddress(to)}). Your wallet shows the payment before it is sent.</p>
        <button type="button" className="as-link id-close" onClick={close}>Cancel</button>
      </div>
    </div>
  );
}

export const WALLET_LOGO: Record<WalletId, string> = { kasware: '/brand/wallets/kasware.png', kaspire: '/brand/wallets/kaspire.png', kastle: '/brand/wallets/kastle.png' };
export const WALLET_INSTALL: Record<WalletId, string> = { kasware: KASWARE_INSTALL_URL, kaspire: KASPIRE_INSTALL_URL, kastle: KASTLE_INSTALL_URL };

function SignInModal() {
  const step = useIdentity((s) => s.step);
  const problem = useIdentity((s) => s.problem);
  const problemKind = useIdentity((s) => s.problemKind);
  const notice = useIdentity((s) => s.notice);
  const after = useIdentity((s) => s.after);
  const adult = useIdentity((s) => s.adult);
  const network = useIdLite((s) => s.config?.network ?? '');
  const onPage = useIdLite((s) => s.panel !== null);
  // a wallet added while the modal is open (installed in another tab, then back here): look again on focus
  const [, recheck] = useState(0);
  useEffect(() => {
    const again = () => recheck((n) => n + 1);
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, []);
  const wallets = installedWallets();
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') closeModal(); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  const netName = network === 'mainnet' ? 'Mainnet' : 'Testnet 10';
  const hint = problemKind === 'network' ? `Open your wallet, switch its network to ${netName}, then press Connect again.`
    : problemKind === 'rejected' ? 'Nothing was signed. Press Connect to try again.'
    : problemKind === 'account' ? `Pick a standard account on ${netName} in your wallet, then press Connect again.`
    : problemKind ? 'Press Connect to try again.' : null;
  return (
    <div className="lobby-modal-wrap id-modal-wrap id-top" onMouseDown={(e) => { if (e.target === e.currentTarget && step === null) closeModal(); }}>
      <div className="glass id-modal id-signin" role="dialog" aria-label="Sign in with Kaspa">
        <button type="button" className="id-x" onClick={closeModal} disabled={step !== null} aria-label="Close">×</button>
        <div className="id-signin-head">
          <span className="id-signin-mark"><KaspaMark /></span>
          <div>
            <h2>Sign in with Kaspa</h2>
            <p>{FLAGS.walletRequired ? 'Free · one signature' : 'Optional · free · one signature'}</p>
          </div>
        </div>
        {notice && <div className="id-notice" role="status">{notice}</div>}
        {after && !notice && <div className="id-notice" role="status">Sign in to buy. You stay in the Shop and go straight on to your item.</div>}
        {wallets.length === 0 ? <WalletGuide network={network} /> : (
          <>
            <ul className="id-perks">
              <li><span>✦</span> Your .kas name on your seal</li>
              <li><span>🏆</span> Your races on the leaderboard, plus badges</li>
              <li><span>◇</span> No transaction and no fee: you sign one message</li>
            </ul>
            <label className="id-adult">
              <input type="checkbox" checked={adult} onChange={(e) => setAdult(e.target.checked)} /> I am 18 or older
            </label>
            <div className="id-wallet-list">
              {WALLET_IDS.map((w) => {
                const has = wallets.includes(w);
                return (
                  <div key={w} className={`id-wallet-row ${has ? '' : 'missing'}`}>
                    <img src={WALLET_LOGO[w]} alt="" width={40} height={40} />
                    <div className="id-wallet-info">
                      <b>{WALLET_LABEL[w]}</b>
                      <span className={has ? 'ok' : ''}>{has ? '● Detected in this browser' : 'Browser extension · not installed'}</span>
                    </div>
                    {has ? (
                      <button type="button" className="btn primary" disabled={!adult || step !== null} onClick={() => void signIn(w)}>Connect</button>
                    ) : (
                      <a className="btn" href={WALLET_INSTALL[w]} target="_blank" rel="noopener noreferrer">Install ↗</a>
                    )}
                  </div>
                );
              })}
            </div>
            {!adult && <p className="id-fine id-center">Tick the box above to connect.</p>}
            {network === 'testnet-10' && <p className="id-fine id-center">Testnet 10: set your wallet to Testnet 10.</p>}
          </>
        )}
        {step && <div className="id-step"><span className="spin" aria-hidden /> {step}</div>}
        {problem && <div className="id-problem" role="alert">{problem}{hint && <span className="id-problem-hint">{hint}</span>}</div>}
        <button type="button" className="as-link id-close" onClick={closeModal} disabled={step !== null}>{FLAGS.walletRequired || onPage ? 'Not now' : 'Not now · keep racing as a guest'}</button>
      </div>
    </div>
  );
}

/** The onboarding guide: no wallet in this browser. A sponsored first race hooks in here. */
export function WalletGuide({ network }: { network: string }) {
  return (
    <div className="id-guide">
      <h3>Get a Kaspa wallet in 1 minute</h3>
      <ol>
        <li>Add a free wallet extension to your browser:
          <div className="id-wallet-list">
            {WALLET_IDS.map((w) => (
              <div key={w} className="id-wallet-row">
                <img src={WALLET_LOGO[w]} alt="" width={40} height={40} />
                <div className="id-wallet-info"><b>{WALLET_LABEL[w]}</b><span>Browser extension</span></div>
                <a className="btn primary" href={WALLET_INSTALL[w]} target="_blank" rel="noopener noreferrer">Install ↗</a>
              </div>
            ))}
          </div>
          <span className="id-soft">Official sites: <a href={KASWARE_HOME_URL} target="_blank" rel="noopener noreferrer">kasware.xyz</a> · <a href={KASPIRE_HOME_URL} target="_blank" rel="noopener noreferrer">kaspire.kaslab.space</a> · <a href={KASTLE_HOME_URL} target="_blank" rel="noopener noreferrer">kastle.cc</a></span>
        </li>
        <li>Create a new wallet and write the recovery words down on paper. Never share them: nobody from Kasseal will ever ask.</li>
        <li>{network === 'testnet-10' ? 'Switch the wallet to Testnet 10, then come back here' : 'Come back here'} and press Sign in.</li>
      </ol>
      <p className="id-fine">{FLAGS.walletRequired ? 'Signing in costs nothing. Racing needs a small deposit you can withdraw any time.' : 'Signing in costs nothing and needs no KAS. You can keep racing as a guest.'}</p>
    </div>
  );
}

function IdToasts() {
  const toasts = useIdentity((s) => s.toasts);
  if (toasts.length === 0) return null;
  return (
    <div className="id-toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`id-toast ${t.kind}`}>
          {t.text}
          {t.href && <a href={t.href} target="_blank" rel="noopener noreferrer"> view ↗</a>}
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ pages (Shop, Leaderboard)

/** A full-screen page over the lobby: header with Back (Esc) and the page tabs, a strip while a race room is waiting. */
function Page({ title, sub, children, variant }: { title: string; sub: string; children: ReactNode; variant?: 'shop-page' }) {
  const panel = useIdLite((s) => s.panel);
  return (
    <div className={`id-page ${variant ?? ''}`} role="dialog" aria-label={title}>
      <header className="id-page-head">
        <button type="button" className="id-back" onClick={closePage}>← Lobby <span className="id-key">Esc</span></button>
        <nav className="id-page-tabs" aria-label="Pages">
          <button type="button" className={`tab ${panel === 'shop' ? 'active' : ''}`} onClick={() => openPage('shop')}>Shop</button>
          <button type="button" className={`tab ${panel === 'board' ? 'active' : ''}`} onClick={() => openPage('board')}>Leaderboard</button>
        </nav>
        <div className="id-page-me"><SignInChip /></div>
      </header>
      <RoomStrip />
      <main className="id-page-body">
        {!variant && (
          <div className="id-page-title">
            <h1>{title}</h1>
            <p>{sub}</p>
          </div>
        )}
        {children}
      </main>
    </div>
  );
}

/** While the player sits in a room, a strip says so (a public race can start while they browse). */
function RoomStrip() {
  const room = useNet((s) => s.room);
  const pub = useNet((s) => s.pub);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!pub) return;
    const t = setInterval(() => tick((n) => n + 1), 500);
    return () => clearInterval(t);
  }, [pub]);
  if (!room) return null;
  const humans = room.players.filter((p) => p.connected).length;
  const left = pub ? Math.max(0, Math.ceil((pub.startsAtMs - Date.now()) / 1000)) : null;
  return (
    <div className="id-room-strip">
      <span className="dot" aria-hidden />
      {room.kind === 'public' ? 'Public race' : 'Private room'} · {humans}/10 racers
      {left !== null && left > 0 && <> · starts in <b>0:{String(left).padStart(2, '0')}</b></>}
      <button type="button" className="as-link" onClick={closePage}>Back to the room</button>
    </div>
  );
}

/** End of the Shop's Colour row: every Shop purchase goes to the Kaspa Dollar fund (on every network). Opens kaspadollar.com. */
function KsdBadge() {
  return (
    <a className="shop-ksd" href={KSD_URL} target="_blank" rel="noopener" title="The full amount of every Shop purchase goes to Kaspa Dollar. Open kaspadollar.com">
      <span className="shop-ksd-logo" aria-hidden>
        {KSD_LOGO ? <img src={KSD_LOGO} alt="" width={26} height={26} decoding="async" draggable={false} /> : <span data-placeholder="ksd-logo">KSD</span>}
      </span>
      <span>All Shop purchases go to <b>Kaspa Dollar</b></span>
      <svg className="shop-ksd-heart" width="12" height="12" viewBox="0 0 24 24" aria-hidden><path fill="currentColor" d="M12 21s-7.5-4.6-9.6-9.2C.9 8.4 3 4.5 6.8 4.5c2.1 0 3.6 1.2 4.4 2.5.8-1.3 2.3-2.5 4.4-2.5 3.8 0 5.9 3.9 4.4 7.3C19.5 16.4 12 21 12 21z" /></svg>
    </a>
  );
}

function SignInNudge({ what }: { what: string }) {
  return (
    <div className="id-nudge glass">
      <p>{what}</p>
      <button type="button" className="btn primary" onClick={openSignIn}>Sign in with Kaspa</button>
    </div>
  );
}

// ------------------------------------------------------------------ shop

type Look = { bodyColor?: string; hex?: string; head?: string; neck?: string; face?: string; body?: string; name: string };
type Tab = 'all' | 'sets' | 'colour' | 'head' | 'face' | 'neck' | 'body';
const TABS: { id: Tab; label: string }[] = [{ id: 'all', label: 'All' }, { id: 'sets', label: 'Sets' }, { id: 'colour', label: 'Colours' }, { id: 'head', label: 'Head' }, { id: 'face', label: 'Face' }, { id: 'neck', label: 'Neck' }, { id: 'body', label: 'Body' }];
const SLOT_LABEL: Record<string, string> = { bodyColor: 'Skin', head: 'Head', face: 'Face', neck: 'Neck', body: 'Body' };
const iconUrl = (icon: string): string => `${import.meta.env.BASE_URL}ui/shop/${icon}.webp`;
const tabOf = (i: ShopItem): Tab => (i.field === 'bodyColor' ? 'colour' : (i.field as Tab));

/** SHARE: "show off my fit": the server makes the card from the items this address owns (never try-on ones). */
function ShareFitButton({ token, outfit }: { token: string; outfit: Record<string, string | undefined> }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await playApi.shareFit(token, outfit);
      openShare({ kind: 'fit', code: r.code, text: 'My Seal Race fit 🦭' });
    } catch (e) {
      setErr((e as Error).message || 'Try again in a moment.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="btn share-btn shop-share" onClick={() => void go()} disabled={busy} title={err ?? 'A picture of your seal in the items you own, to post'}>
        <svg viewBox="0 0 24 24" aria-hidden><path fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" d="M12 15V3m0 0L7.5 7.5M12 3l4.5 4.5M5 12v6.5A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V12" /></svg>
        {busy ? 'Making your card…' : 'Share my fit'}
      </button>
      {err && <span className="shop-share-err" role="status">{err}</span>}
    </>
  );
}

/** A lobby-style stage (the seal on a glowing pod under the
 * lobby's sky) beside a glass panel: slot tabs, tiles with the item pictures, the picked item's bar with one button. */
function ShopPage() {
  const session = useIdentity((s) => s.session);
  const me = useIdentity((s) => s.me);
  const buying = useIdentity((s) => s.buying);
  const myL = useLobby((s) => s.myLoadout);
  const [hoverLook, setHoverLook] = useState<Look | null>(null);
  const [picked, setPickedItem] = useState<ShopItem | null>(null);
  const [pickedSet, setPickedSet] = useState<ShopBundle | null>(null);
  const setPicked = (i: ShopItem | null) => { setPickedItem(i); setPickedSet(null); };
  const pickSet = (b: ShopBundle | null) => { setPickedSet(b); setPickedItem(null); };
  const bundles = shopBundlesShowcase();
  const [tab, setTab] = useState<Tab>('all');
  // opening the Shop asks again about purchases still confirming (saved in this browser and kept by the server)
  useEffect(() => { void refreshMe(); }, []);
  const items = shopShowcase();
  const anyOnSale = shopItems().length > 0;
  const tryOn = useIdLite((s) => !!s.config?.tryOn);
  // free try-on: every item wears like an owned one (the server allows it too)
  // a bought bundle owns its items
  const chainOwned = useChainOwned(); // the Locker's items, read from the chain (switch off: none)
  const purchased = [...(me?.owned ?? []), ...chainOwned];
  const owned = new Set([...ownedItemIds(purchased), ...(tryOn ? [...items.map((i) => i.id), ...bundles.map((b) => b.id)] : [])]);
  const free = LOADOUT_OPTIONS.bodyColor.filter((c) => PICKABLE_COLORS.includes(c));
  const lookOf = (i: ShopItem): Look => (i.field === 'bodyColor' ? { hex: i.hex ?? '#70c7ba', name: i.name } : { [i.field]: i.value, name: i.name });
  const ownedSkin = items.find((i) => i.field === 'bodyColor' && i.value === myL.bodyColor);
  const wearing = { hex: ownedSkin?.hex ?? bodyHex(myL.bodyColor) ?? '#70c7ba', head: myL.head, neck: myL.neck, face: myL.face ?? 'none', body: myL.body ?? 'none' };
  const setLook = (b: ShopBundle): Look => { const l: Look = { name: b.name }; for (const id of b.items) { const it = items.find((x) => x.id === id); if (it) (l as Record<string, string>)[it.field] = it.value; } return l; };
  const look = hoverLook ?? (picked ? lookOf(picked) : pickedSet ? setLook(pickedSet) : null);
  const shown = { hex: look?.hex ?? wearing.hex, head: look?.head ?? wearing.head, neck: look?.neck ?? wearing.neck, face: look?.face ?? wearing.face, body: look?.body ?? wearing.body };
  const hover = (l: Look) => ({ onMouseEnter: () => setHoverLook(l), onMouseLeave: () => setHoverLook(null), onFocus: () => setHoverLook(l), onBlur: () => setHoverLook(null) });
  // set-only parts are shown inside their set, not as tiles of their own
  const tiles = items.filter((i) => !i.setOnly);
  const list = tiles.filter((i) => tab === 'all' || tabOf(i) === tab);
  const equippedOf = (i: ShopItem): boolean => myL[i.field] === i.value;
  const flash = useIdentity((s) => s.flash);
  // after a sign-in started from "Sign in to buy": that item picked again, in view, its button glowing; with the Shop
  // contract the purchase confirm opens (nothing is paid before the player confirms it)
  useEffect(() => {
    onSignInAfter((a) => {
      const set = bundles.find((b) => b.id === a.buy);
      const item = items.find((i) => i.id === a.buy);
      if (set) pickSet(set); else if (item) setPicked(item);
      if (FLAGS.shopContract) askBuyItem(a.buy);
    });
    return () => onSignInAfter(null);
  });
  useEffect(() => {
    if (!flash) return undefined;
    document.querySelector(`[data-shop-id="${CSS.escape(flash)}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const t = setTimeout(clearFlash, 2600);
    return () => clearTimeout(t);
  }, [flash]);
  const outfit = (['head', 'face', 'neck', 'body'] as const).filter((slot) => slot !== 'body' || items.some((i) => i.field === 'body')).map((slot) => ({ slot, item: items.find((i) => i.field === slot && i.value === myL[slot]) }));

  return (
    <Page title="Shop" sub="" variant="shop-page">
      <div className="shop">
        <section className="shop-stage">
          <ShopPreview hex={shown.hex} head={shown.head} neck={shown.neck} face={shown.face} body={shown.body} label="" />
          <div className="shop-stage-top">
            <span className="shop-eyebrow">Shop</span>
            <span className="shop-stage-tools">
              <span className="shop-hint">Drag to turn</span>
              {session && <ShareFitButton token={session.token} outfit={{ bodyColor: myL.bodyColor, head: myL.head, neck: myL.neck, face: myL.face, body: myL.body }} />}
            </span>
          </div>
          <div className="shop-outfit" aria-label="Your outfit">
            {outfit.map(({ slot, item }) => (
              <button key={slot} type="button" className={`shop-slot ${item ? 'full' : ''}`} title={item ? `Take off ${item.name}` : `${SLOT_LABEL[slot]}: nothing on`}
                onClick={() => item && setMyLoadout({ [slot]: DEFAULT_LOADOUT[slot] })}>
                {item?.icon ? <img src={iconUrl(item.icon)} alt="" /> : <span className="shop-slot-empty" aria-hidden>+</span>}
                <span className="shop-slot-name">{SLOT_LABEL[slot]}</span>
              </button>
            ))}
          </div>
          <div className={`shop-pick glass ${flash && (picked?.id === flash || pickedSet?.id === flash) ? 'flash' : ''}`}>
            {picked ? (
              <>
                <div className="shop-pick-text">
                  <span className="shop-tag">{SLOT_LABEL[picked.field] ?? picked.field}</span>
                  <b>{picked.name}</b>
                  <span className="shop-fine">{picked.starter ? 'Free starter item: every seal has one' : tryOn && !purchased.includes(picked.id) ? `Free to wear while we test${FLAGS.shopContract && onSale(picked) ? ` · ${picked.priceKas} KAS to own it on chain` : ''}` : owned.has(picked.id) ? (picked.earnedBy ? 'Earned: yours for winning a race' : 'Yours on your Kaspa address') : picked.earnedBy ? 'Never sold: win a race against other players to earn it' : onSale(picked) ? `${picked.priceKas} KAS · fixed price, nothing random` : 'On sale soon'}</span>
                </div>
                <ItemAction item={picked} owned={owned.has(picked.id)} state={buying[picked.id]} equipped={equippedOf(picked)} canBuy={!!session} big purchased={purchased.includes(picked.id)} />
              </>
            ) : pickedSet ? (
              <>
                <div className="shop-pick-text">
                  <span className="shop-tag epic">Epic set</span>
                  <b>{pickedSet.name}</b>
                  <span className="shop-fine">{setLine(pickedSet)}</span>
                </div>
                <SetAction bundle={pickedSet} items={items} owned={owned} purchased={purchased} state={buying[pickedSet.id]} canBuy={!!session} />
              </>
            ) : (
              <div className="shop-pick-text">
                <b>Dress your seal</b>
                <span className="shop-fine">Hover an item to try it on, click it to pick it. Every item has a fixed price in KAS and is yours on your Kaspa address.</span>
              </div>
            )}
          </div>
        </section>

        <section className="shop-panel glass">
          <div className="shop-colours">
            <span className="shop-label">Colour</span>
            {free.map((c) => {
              const hex = bodyHex(c) ?? '#70c7ba';
              const on = myL.bodyColor === c;
              return <button key={c} type="button" className={`shop-swatch ${on ? 'on' : ''}`} style={{ background: hex }} aria-pressed={on} aria-label={c} title={c} onClick={() => { setPicked(null); setMyLoadout({ bodyColor: c }); }} {...hover({ hex, name: c })} />;
            })}
            <KsdBadge />
          </div>
          <nav className="shop-tabs" aria-label="Item slots">
            {TABS.map((t) => {
              const n = t.id === 'all' ? tiles.length + bundles.length : t.id === 'sets' ? bundles.length : tiles.filter((i) => tabOf(i) === t.id).length;
              if (n === 0 && t.id !== 'all') return null; // a slot with nothing in the catalogue (Body while the jacket is off)
              return <button key={t.id} type="button" className={`shop-tab ${tab === t.id ? 'on' : ''}`} onClick={() => setTab(t.id)}>{t.label}{n > 0 && <span>{n}</span>}</button>;
            })}
          </nav>
          {FLAGS.shopContract && session && <LockerCard />}
          {tryOn && <p className="shop-fine">Free try-on: wear any skin or item in the lobby and in races while we test.</p>}
          {anyOnSale && !session && !tryOn && (
            <div className="shop-nudge"><span>Sign in to buy. You pay from your own wallet.</span><button type="button" className="btn primary small" onClick={() => openSignInFor(picked ? { buy: picked.id } : pickedSet ? { buy: pickedSet.id } : null)}>Sign in with Kaspa</button></div>
          )}
          {!anyOnSale && !tryOn && items.length > 0 && <p className="shop-fine">Preview only: buying opens soon.</p>}
          {list.length === 0 && !((tab === 'all' || tab === 'sets') && bundles.length > 0) ? (
            <div className="shop-empty"><b>New items are on their way.</b><span>Skins, hats and more will appear here.</span></div>
          ) : (
            <div className="shop-tiles">
              {(tab === 'all' || tab === 'sets') && bundles.map((b) => {
                const has = b.items.every((id) => owned.has(id)) || owned.has(b.id);
                const parts = b.items.map((id) => items.find((x) => x.id === id)).filter((x): x is ShopItem => !!x);
                const full = parts.reduce((a, x) => a + x.priceKas, 0);
                const price = bundlePriceKas(b, purchased);
                return (
                  <button key={b.id} type="button" data-shop-id={b.id} className={`shop-tile set ${pickedSet?.id === b.id ? 'picked' : ''}${flash === b.id ? ' flash' : ''}`} onClick={() => pickSet(pickedSet?.id === b.id ? null : b)} {...hover(setLook(b))}>
                    <span className="shop-tile-art set">{parts.map((x) => x.icon && <img key={x.id} src={iconUrl(x.icon)} alt="" loading="lazy" />)}</span>
                    <span className="shop-tile-name">{b.name}</span>
                    <span className="shop-tile-foot">
                      <span className="shop-tag epic">Epic set</span>
                      {purchased.includes(b.id) || (has && !tryOn) ? <span className="shop-price own">Owned</span>
                        : bundleOnSale(b) ? <span className="shop-price">{full > (price ?? b.priceKas) && <s>{full}</s>} {price ?? b.priceKas} KAS</span>
                        : <span className="shop-price soon">Soon</span>}
                    </span>
                  </button>
                );
              })}
              {tab !== 'sets' && list.map((i) => {
                const isOwned = owned.has(i.id);
                return (
                  <button key={i.id} type="button" data-shop-id={i.id} className={`shop-tile slot-${i.field} ${picked?.id === i.id ? 'picked' : ''}${flash === i.id ? ' flash' : ''}`} onClick={() => setPicked(picked?.id === i.id ? null : i)} {...hover(lookOf(i))}>
                    <span className="shop-tile-art">
                      {i.icon ? <img src={iconUrl(i.icon)} alt="" loading="lazy" />
                        : <span className={`shop-orb ${i.hex === GALAXY_HEX ? 'galaxy' : ''}`} style={i.hex === GALAXY_HEX ? undefined : { background: i.hex ?? '#70c7ba' }} />}
                    </span>
                    <span className="shop-tile-name">{i.name}</span>
                    <span className="shop-tile-foot">
                      <span className="shop-tag">{SLOT_LABEL[i.field] ?? i.field}</span>
                      {/* the real price shows even on free try-on; only owned, starter and earned items differ */}
                      {equippedOf(i) && isOwned ? <span className="shop-price on">Wearing</span>
                        : i.starter ? <span className="shop-price own">Free</span>
                        : purchased.includes(i.id) || (isOwned && !tryOn) ? <span className="shop-price own">Owned</span>
                        : i.earnedBy ? <span className="shop-price soon">Win a race</span>
                        : onSale(i) ? <span className="shop-price">{i.priceKas} KAS</span>
                        : <span className="shop-price soon">Soon</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </section>
      </div>
      {FLAGS.shopContract && <ShopConfirm />}
    </Page>
  );
}

/** A bundle's line under its name: what is in it and what it costs this player. */
function setLine(b: ShopBundle): string {
  const parts = b.items.map((id) => SHOP_ITEMS.find((x) => x.id === id)?.name ?? id).join(' + ');
  return `${parts} · only sold as this set`;
}

/** A bundle's one button: Wear set (both in one tap) when owned, else Buy at this player's price. */
function SetAction({ bundle, items, owned, purchased, state, canBuy }: { bundle: ShopBundle; items: ShopItem[]; owned: Set<string>; purchased: readonly string[]; state: string | undefined; canBuy: boolean }) {
  const parts = bundle.items.map((id) => items.find((x) => x.id === id)).filter((x): x is ShopItem => !!x);
  const bought = parts.every((p) => purchased.includes(p.id)) || purchased.includes(bundle.id);
  const wearSet = () => setMyLoadout(Object.fromEntries(parts.map((p) => [p.field, p.value])));
  if (parts.every((p) => owned.has(p.id)) && FLAGS.shopContract && !bought && bundleOnSale(bundle) && !canBuy) {
    // free try-on with the Shop contract, signed out: wear it, or sign in here to buy it
    return <span className="shop-acts"><button type="button" className="btn big" onClick={wearSet}>Wear set</button><button type="button" className="btn primary big" onClick={() => openSignInFor({ buy: bundle.id })}>Sign in to buy</button></span>;
  }
  if (parts.every((p) => owned.has(p.id)) && (!FLAGS.shopContract || bought || !bundleOnSale(bundle) || !canBuy)) {
    return <button type="button" className="btn primary big" onClick={wearSet}>Wear set</button>;
  }
  if (state) return <span className="id-step small"><span className="spin" aria-hidden /> {state}</span>;
  if (!bundleOnSale(bundle)) return <button type="button" className="btn big" disabled>Coming soon</button>;
  if (!canBuy) return <button type="button" className="btn primary big" onClick={() => openSignInFor({ buy: bundle.id })}>Sign in to buy</button>;
  const price = bundlePriceKas(bundle, purchased) ?? bundle.priceKas;
  if (FLAGS.shopContract) {
    // free try-on stays (testnet); buying records the set in the Locker on chain
    const wear = parts.every((p) => owned.has(p.id)) ? <button type="button" className="btn big" onClick={wearSet}>Wear set</button> : null;
    return <span className="shop-acts">{wear}<button type="button" className="btn primary big" onClick={() => askBuyItem(bundle.id)}>Buy set · {price} KAS</button></span>;
  }
  return <button type="button" className="btn primary big" onClick={() => void buy({ id: bundle.id, name: bundle.name, priceKas: price })}>Buy set · {price} KAS</button>;
}

/** The picked item's one button: Buy (price), Equip / Take off, or its purchase step. */
function ItemAction({ item, owned, state, equipped, canBuy, big, purchased = false }: { item: ShopItem; owned: boolean; state: string | undefined; equipped: boolean; canBuy: boolean; big?: boolean; purchased?: boolean }) {
  const cls = big ? ' big' : '';
  if (FLAGS.shopContract && owned && !purchased && onSale(item) && !canBuy && !item.starter && !item.earnedBy) {
    // free try-on with the Shop contract, signed out: wear it, or sign in here to buy it
    return (
      <span className="shop-acts">
        <button type="button" className={`btn${cls}`} onClick={() => setMyLoadout({ [item.field]: equipped ? DEFAULT_LOADOUT[item.field] : item.value })}>{equipped ? 'Take off' : 'Wear'}</button>
        <button type="button" className={`btn primary${cls}`} onClick={() => openSignInFor({ buy: item.id })}>Sign in to buy</button>
      </span>
    );
  }
  if (FLAGS.shopContract && owned && !purchased && onSale(item) && canBuy) {
    // on testnet: wear it free (try-on) or buy it into the Locker on chain
    return (
      <span className="shop-acts">
        <button type="button" className={`btn${cls}`} onClick={() => setMyLoadout({ [item.field]: equipped ? DEFAULT_LOADOUT[item.field] : item.value })}>{equipped ? 'Take off' : 'Wear'}</button>
        <button type="button" className={`btn primary${cls}`} onClick={() => askBuyItem(item.id)}>Buy · {item.priceKas} KAS</button>
      </span>
    );
  }
  if (owned) return <button type="button" className={`btn ${equipped ? '' : 'primary'}${cls}`} onClick={() => setMyLoadout({ [item.field]: equipped ? DEFAULT_LOADOUT[item.field] : item.value })}>{equipped ? 'Take off' : 'Wear'}</button>;
  if (state) return <span className="id-step small"><span className="spin" aria-hidden /> {state}</span>;
  if (item.earnedBy) return <button type="button" className={`btn${cls}`} disabled>Win a race to earn it</button>;
  if (!onSale(item)) return <button type="button" className={`btn${cls}`} disabled>Coming soon</button>;
  if (!canBuy) return <button type="button" className={`btn primary${cls}`} onClick={() => openSignInFor({ buy: item.id })}>Sign in to buy</button>;
  return <button type="button" className={`btn primary${cls}`} onClick={() => (FLAGS.shopContract ? askBuyItem(item.id) : void buy(item))}>Buy · {item.priceKas} KAS</button>;
}

/** The Shop contract's confirm sheet (price for this buyer, fund, Locker deposit, no refunds) before the wallet. */
function askBuyItem(id: string): void {
  if (!needSession({ buy: id })) return; // signed out or expired: sign in here, then on to this purchase
  void import('./shopChain').then((m) => { shopChainMod = m; void m.askBuy(id); });
}

// ------------------------------------------------------------------ leaderboard

const BY_LABEL: Record<LeaderboardBy, string> = { wins: 'Wins', races: 'Races', coins: 'Coins', 'glacier-run': 'Glacier Run', 'ice-canyon': 'Ice Canyon' };
const fmtValue = (by: LeaderboardBy, v: number): string => (by === 'glacier-run' || by === 'ice-canyon' ? `${(v / 1000).toFixed(2)} s` : String(v));
const fmtMs = (ms: number | null): string => (ms === null ? '—' : `${(ms / 1000).toFixed(2)} s`);

function LeaderboardPage() {
  const [by, setBy] = useState<LeaderboardBy>('wins');
  const [season, setSeason] = useState<string | null>(null);
  const [data, setData] = useState<LeaderboardWire | null>(null);
  const [failed, setFailed] = useState(false);
  const session = useIdentity((s) => s.session);
  const me = useIdentity((s) => s.me);
  useEffect(() => {
    let live = true;
    setFailed(false);
    playApi.leaderboard(season, by).then((d) => { if (live) setData(d); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [by, season]);
  const rows = data?.rows ?? [];
  const top = rows.slice(0, 3);
  return (
    <Page title="Leaderboard" sub={`${data ? `Season ${data.season}` : 'This season'} · signed-in players · wins and podiums count in Quick Races with 2 or more signed-in racers`}>
      <KaspaTrackers />
      <div className="id-board-bar">
        <div className="id-tabs">
          {(Object.keys(BY_LABEL) as LeaderboardBy[]).map((b) => (
            <button key={b} type="button" className={`id-tab ${by === b ? 'on' : ''}`} onClick={() => setBy(b)}>{BY_LABEL[b]}</button>
          ))}
        </div>
        {data && data.seasons.length > 1 && (
          <select className="id-season" value={data.season} onChange={(e) => setSeason(e.target.value)} aria-label="Season">
            {data.seasons.map((x) => <option key={x} value={x}>{x}</option>)}
          </select>
        )}
      </div>
      <div className="id-board-grid">
        <section>
          {failed ? <p className="id-fine">The leaderboard cannot be loaded right now.</p> : !data ? <p className="id-fine">Loading…</p> : rows.length === 0 ? (
            <div className="id-empty glass"><div className="id-empty-icon" aria-hidden>🏁</div><p><b>No races yet this season.</b> Sign in and race to be first on the board.</p></div>
          ) : (
            <>
              <div className="id-podium">
                {[top[1], top[0], top[2]].map((r, i) => r ? <PodiumCard key={r.address} row={r} by={data.by} place={[2, 1, 3][i]!} me={session?.address === r.address} /> : <div key={i} />)}
              </div>
              <ol className="id-board glass">
                {rows.slice(3).map((r) => <BoardRow key={r.address} row={r} by={data.by} me={session?.address === r.address} />)}
              </ol>
            </>
          )}
        </section>
        <aside className="id-side">
          {session && me ? (
            <div className="glass id-mine">
              <h2>You</h2>
              <div className="id-mine-name">{me.name}</div>
              <dl>
                <dt>Races</dt><dd>{me.stats.races}</dd>
                <dt>Wins</dt><dd>{me.stats.wins}</dd>
                <dt>Podiums</dt><dd>{me.stats.podiums}</dd>
                <dt>Coins</dt><dd>{me.stats.coins}</dd>
                <dt>Glacier Run</dt><dd>{fmtMs(me.stats.bestGlacierMs)}</dd>
                <dt>Ice Canyon</dt><dd>{fmtMs(me.stats.bestCanyonMs)}</dd>
              </dl>
            </div>
          ) : <SignInNudge what="Sign in to put your races on the board and earn badges. It costs nothing." />}
          <div className="glass id-badge-list">
            <h2>Badges</h2>
            <ul>
              {BADGES.map((b) => {
                const got = me?.badges.includes(b.id) ?? false;
                return (
                  <li key={b.id} className={got ? 'got' : ''}>
                    <BadgeIcon id={b.id} name={b.name} locked={!got} />
                    <span><b>{b.name}</b><br />{b.text}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        </aside>
      </div>
    </Page>
  );
}

function NameLink({ row }: { row: LeaderboardRowWire }) {
  const url = profileUrl(row.address);
  return url ? <a className="id-name" href={url} target="_blank" rel="noopener noreferrer" title={row.address}>{row.name}</a> : <span className="id-name">{row.name}</span>;
}

function PodiumCard({ row, by, place, me }: { row: LeaderboardRowWire; by: LeaderboardBy; place: number; me: boolean }) {
  return (
    <div className={`id-pod glass p${place} ${me ? 'me' : ''}`}>
      <div className="id-pod-place">{place}</div>
      <NameLink row={row} />
      <Badges ids={row.badges} max={4} />
      <div className="id-pod-val">{fmtValue(by, row.value)}</div>
    </div>
  );
}

function BoardRow({ row, by, me }: { row: LeaderboardRowWire; by: LeaderboardBy; me: boolean }) {
  return (
    <li className={me ? 'me' : ''}>
      <span className="id-rank">{row.rank}</span>
      <NameLink row={row} />
      <Badges ids={row.badges} max={4} />
      <span className="id-val">{fmtValue(by, row.value)}</span>
    </li>
  );
}

// ------------------------------------------------------------------ results: the season board under the ranking

export function ResultsBoard({ practice }: { practice: boolean }) {
  const [data, setData] = useState<LeaderboardWire | null>(null);
  const session = useIdentity((s) => s.session);
  useEffect(() => {
    let live = true;
    void initIdentity();
    playApi.leaderboard(null, 'wins').then((d) => { if (live) setData(d); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const rows = data?.rows.slice(0, 5) ?? [];
  return (
    <div className="id-res-board">
      <div className="id-res-head">
        <span className="eyebrow">Season leaderboard · Wins</span>
        <button type="button" className="as-link" onClick={() => openPage('board')}>Full leaderboard →</button>
      </div>
      {!data ? <p className="id-fine">Loading…</p> : rows.length === 0 ? <p className="id-fine">No wins on the board yet this season.</p> : (
        <ol>
          {rows.map((r) => (
            <li key={r.address} className={session?.address === r.address ? 'me' : ''}>
              <span className="rk">{r.rank}</span><NameLink row={r} /><Badges ids={r.badges} max={3} /><span className="vl">{r.value}</span>
            </li>
          ))}
        </ol>
      )}
      <p className="id-fine">{practice ? 'Practice races with only test bots do not count. ' : ''}{session ? '' : 'Sign in to put your races on the board.'}</p>
    </div>
  );
}
