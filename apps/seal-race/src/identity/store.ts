/**
 * Kaspa identity on the client: optional and out of the way. A player who
 * never presses "Sign in" sees nothing new except that button.
 *
 * - Sign in: one modal, one wallet prompt to connect, one to sign the play challenge (no transaction). The session
 *   (7 days) is kept in this browser per network and rides on the game socket, so the room shows the Kaspa name.
 * - The shop and tips pay from the player's own wallet (`wallets.ts`); the shop then asks the server to check the
 *   payment on L1, tips only show a toast once the transaction is accepted.
 */
import { create } from 'zustand';
import { SHOP_BUNDLES, SHOP_ITEMS, shopBundlesFor, shopItemsFor, SOMPI_PER_KAS } from '@kasseal/seal-race-net';
import type { PlayMeWire, ShopBundle, ShopItem } from '@kasseal/seal-race-net';
import { setNetAuth } from '../net';
import { setMyLoadout, useLobby } from '../lobby/store';
import { ApiError, playApi } from './api';
import { useIdLite } from './lite';
import { useUi } from '../store';
import { FLAGS } from '../chain/flags';
import { confirmWallet, connectWallet, installedWallets, payWithWallet, signWithWallet, WALLET_LABEL, WalletProblem } from './wallets';
import { setMismatch } from './walletWatch';
import { claimDelayMs, claimOutcome, dropPendingBuy, loadPendingBuys, savePendingBuy } from './pendingBuys';
import type { PendingBuy } from './pendingBuys';
import type { WalletAccount, WalletId } from './wallets';

export interface Session {
  token: string;
  address: string;
  expiresMs: number;
  wallet: WalletId;
}

export interface IdToast {
  id: number;
  text: string;
  href?: string;
  kind: 'info' | 'good' | 'bad';
}

/** What a sign-in started from a page goes on with once it lands (no trip to the lobby). */
export interface SignInAfter {
  /** Buy this item or set (its id): the Shop continues into its purchase. */
  buy: string;
}

export interface IdState {
  session: Session | null;
  me: PlayMeWire | null;
  modal: 'signin' | null;
  /** A sign-in's follow-up (the item the player pressed "Sign in to buy" on). */
  after: SignInAfter | null;
  /** A line over the sign-in modal (an expired session). */
  notice: string | null;
  /** The Shop item to bring back into view after a sign-in (its id), with a short glow. */
  flash: string | null;
  /** The Tip popover's racer. */
  tipFor: { to: string; name: string } | null;
  /** The wallet step in progress, for the modal ("Approve in KasWare…"). */
  step: string | null;
  problem: string | null;
  /** The kind of the last wallet problem (the modal words a hint for it). */
  problemKind: WalletProblem['kind'] | 'server' | null;
  /** One-time "I am 18 or older" (a local checkbox only). */
  adult: boolean;
  toasts: IdToast[];
  /** Shop item id → claim state while a purchase is confirming. */
  buying: Record<string, string>;
}

const ADULT_KEY = 'sealrace.adult';
const sessionKey = (network: string): string => `sealrace.session.${network}`;

function loadAdult(): boolean {
  try { return localStorage.getItem(ADULT_KEY) === '1'; } catch { return false; }
}

export const useIdentity = create<IdState>(() => ({
  session: null, me: null, modal: null, after: null, notice: null, flash: null, tipFor: null, step: null, problem: null, problemKind: null,
  adult: loadAdult(), toasts: [], buying: {},
}));

/** The account the wallet is connected with in this tab (payments need it). */
let account: WalletAccount | null = null;
let toastId = 0;

export function toast(text: string, kind: IdToast['kind'] = 'info', href?: string, ms = 6000): void {
  const t: IdToast = { id: ++toastId, text, kind, ...(href ? { href } : {}) };
  useIdentity.setState((s) => ({ toasts: [...s.toasts.slice(-2), t] }));
  setTimeout(() => useIdentity.setState((s) => ({ toasts: s.toasts.filter((x) => x.id !== t.id) })), ms);
}

function saveSession(network: string, s: Session | null): void {
  try {
    if (s) localStorage.setItem(sessionKey(network), JSON.stringify(s));
    else localStorage.removeItem(sessionKey(network));
  } catch { /* private mode: the session lasts this tab */ }
}

function loadSession(network: string): Session | null {
  try {
    const raw = localStorage.getItem(sessionKey(network));
    if (!raw) return null;
    const s = JSON.parse(raw) as Session;
    return typeof s.token === 'string' && typeof s.address === 'string' && s.expiresMs > Date.now() ? s : null;
  } catch {
    return null;
  }
}

/** The server's config (fetched by `lite.tsx`). */
const configOf = () => useIdLite.getState().config;

let inited = false;
/** Pick up a remembered session (once; never throws). */
export async function initIdentity(): Promise<void> {
  const config = configOf();
  if (inited || !config?.enabled) return;
  inited = true;
  const s = loadSession(config.network);
  if (s) {
    useIdentity.setState({ session: s });
    setNetAuth(s.token, onAuthed);
    void refreshMe();
  }
}

function onAuthed(m: { address: string | null }): void {
  const s = useIdentity.getState().session;
  if (s && m.address === null) {
    // the server no longer knows this session (expired, or the server's key changed): sign in again
    sessionExpired();
    return;
  }
  // a shop item in the saved loadout: the server reset it to the default until the session landed; re-send it. The
  // server checks it against everything this address owns (Shop purchases and the on-chain Locker alike), so this
  // does not wait for GET /play/me (`me` may not be in yet, and its `owned` lists the Shop purchases only)
  const l = useLobby.getState().myLoadout;
  if (Object.entries(l).some(([f, v]) => SHOP_ITEMS.some((i) => i.field === f && i.value === v))) setMyLoadout({ ...l });
}

export async function refreshMe(): Promise<void> {
  const s = useIdentity.getState().session;
  if (!s) return;
  try {
    useIdentity.setState({ me: await playApi.me(s.token) });
    resumePendingBuys(); // purchases still confirming: asked about again (this browser's and the server's list)
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) sessionExpired();
  }
}

/** A page (Shop, Leaderboard) is open over the lobby. */
const onPage = (): boolean => useIdLite.getState().panel !== null;

/**
 * The session ran out (or the server no longer knows it): sign out, and on a page open the sign-in right there with a
 * line saying why (the wallet-required gate asks by itself). `after` is what to go on with once signed in again.
 */
export function sessionExpired(after: SignInAfter | null = null): void {
  if (!useIdentity.getState().session) return;
  signOut(false);
  if (onPage() && !FLAGS.walletRequired) openSignInFor(after, 'Your sign-in expired. Sign in again to go on.');
  else toast('Your sign-in expired. Sign in again to keep your Kaspa name.', 'info');
}

/** Open the sign-in modal (wherever the player is: the lobby, the Shop, the Leaderboard). Takes no arguments: it is used as a click handler. */
export function openSignIn(): void {
  openSignInFor(null);
}

/** Open the sign-in modal and go on with `after` once signed in (a Buy pressed while signed out). */
export function openSignInFor(after: SignInAfter | null, notice: string | null = null): void {
  useIdentity.setState({ modal: 'signin', problem: null, problemKind: null, step: null, after, notice });
}

/**
 * A Buy press: true when the session is good for it, else the sign-in opens (an expired session says so) and the
 * purchase goes on after it.
 */
export function needSession(after: SignInAfter): boolean {
  const s = useIdentity.getState().session;
  if (s && s.expiresMs > Date.now() + 30_000) return true;
  if (s) sessionExpired(after);
  else openSignInFor(after);
  return false;
}

export function closeModal(): void {
  if (useIdentity.getState().step) return;
  useIdentity.setState({ modal: null, problem: null, problemKind: null, after: null, notice: null });
}

/** The Shop's follow-up is done with (the item is in view again). */
export function clearFlash(): void {
  useIdentity.setState({ flash: null });
}

/** The page's own follow-up of a sign-in (the Shop sets it: open the purchase confirm for that item). */
let afterHandler: ((a: SignInAfter) => void) | null = null;
export function onSignInAfter(f: ((a: SignInAfter) => void) | null): void {
  afterHandler = f;
}

export function setAdult(on: boolean): void {
  try { if (on) localStorage.setItem(ADULT_KEY, '1'); else localStorage.removeItem(ADULT_KEY); } catch { /* none */ }
  useIdentity.setState({ adult: on });
}

/** Sign in with a wallet: connect, sign the challenge, keep the session. */
export async function signIn(wallet: WalletId): Promise<void> {
  const cfg = configOf();
  if (!cfg?.enabled) return;
  const label = WALLET_LABEL[wallet];
  try {
    useIdentity.setState({ step: `Connect in ${label}…`, problem: null, problemKind: null });
    const acct = await connectWallet(wallet, cfg.network);
    useIdentity.setState({ step: 'Getting a sign-in message…' });
    const c = await playApi.challenge(acct.address);
    useIdentity.setState({ step: `Sign the message in ${label} (no transaction, no fee)…` });
    const signature = await signWithWallet(acct, c.message);
    const open = await playApi.session({ address: acct.address, nonce: c.nonce, expiresMs: c.expiresMs, signature });
    account = acct;
    const s: Session = { token: open.token, address: open.address, expiresMs: open.expiresMs, wallet };
    saveSession(cfg.network, s);
    inited = true;
    const after = useIdentity.getState().after;
    // the player stays where they are (the Shop, the Leaderboard): only the modal closes
    useIdentity.setState({ session: s, step: null, modal: null, after: null, notice: null, flash: after && onPage() ? after.buy : null });
    useIdLite.setState({ saved: { address: s.address } });
    setNetAuth(s.token, onAuthed);
    await refreshMe();
    toast(`Signed in as ${useIdentity.getState().me?.name ?? 'your Kaspa address'}`, 'good');
    if (after && onPage()) afterHandler?.(after);
  } catch (e) {
    const text = e instanceof WalletProblem || e instanceof ApiError ? e.message : 'Sign-in did not work. Try again.';
    const kind = e instanceof WalletProblem ? e.kind : e instanceof ApiError ? 'server' : 'failed';
    useIdentity.setState({ step: null, problem: text, problemKind: kind });
  }
}

export function signOut(say = true): void {
  const cfg = configOf();
  if (cfg) saveSession(cfg.network, null);
  account = null;
  setMismatch(null); // the session it watched is gone
  useIdentity.setState({ session: null, me: null });
  useIdLite.setState({ saved: null });
  setNetAuth(null);
  if (say) toast(FLAGS.walletRequired ? 'Signed out.' : 'Signed out. You race as a guest.', 'info');
}

/** The wallet account for a payment: the one connected in this tab, else connect again (it must be the session's). */
async function payingAccount(): Promise<WalletAccount> {
  const { session } = useIdentity.getState();
  const config = configOf();
  if (!session || !config) throw new WalletProblem('account', 'Sign in first.');
  await confirmWallet(session.wallet, session.address, config.network); // a wallet switched since the sign-in: nothing is signed
  if (account && account.address === session.address) return account;
  const wallets = installedWallets();
  const id = wallets.includes(session.wallet) ? session.wallet : wallets[0];
  if (!id) throw new WalletProblem('missing', 'No Kaspa wallet in this browser.');
  const a = await connectWallet(id, config.network);
  if (a.address !== session.address) throw new WalletProblem('account', 'Your wallet is on another account than the one you signed in with.');
  account = a;
  return a;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Wait, and never ask the server anything while a race runs (checks resume in the lobby or on the results). */
async function pause(ms: number): Promise<void> {
  await sleep(ms);
  while (useUi.getState().screen === 'race') await sleep(2000);
}

function explorer(txid: string): string | undefined {
  const base = configOf()?.explorerTx;
  return base ? base + txid : undefined;
}

/** Buy a shop item: pay from the wallet, then the server checks the payment on L1 (it may take a few seconds). */
/** Buy an item or a bundle (The Sutton Package) at the price shown (a bundle's is the buyer's own). */
export async function buy(item: Pick<ShopItem, 'id' | 'name' | 'priceKas'>): Promise<void> {
  const config = configOf();
  if (!config?.shopAddress || !needSession({ buy: item.id })) return;
  const session = useIdentity.getState().session!;
  let txid: string;
  try {
    setBuying(item.id, 'Confirm in your wallet…');
    const acct = await payingAccount();
    txid = await payWithWallet(acct, config.shopAddress, BigInt(Math.round(item.priceKas * SOMPI_PER_KAS)), session.token);
  } catch (e) {
    setBuying(item.id, null);
    toast(e instanceof WalletProblem ? e.message : 'The payment did not go through.', 'bad');
    return;
  }
  // saved the moment the wallet answers: a closed tab, a reload or a slow Kaspa API never loses the purchase
  const b: PendingBuy = { itemId: item.id, name: item.name, txid, at: Date.now() };
  savePendingBuy(config.network, session.address, b);
  await followBuy(config.network, session.address, b);
}

function setBuying(itemId: string, v: string | null): void {
  useIdentity.setState((s) => {
    const b = { ...s.buying };
    if (v === null) delete b[itemId];
    else b[itemId] = v;
    return { buying: b };
  });
}

/** The purchases being asked about in this tab (one loop per txid). */
const following = new Set<string>();

/**
 * Ask the server about a saved purchase until it settles: owned (the toast), refused for good (why), or, while this
 * tab stays open and signed in as the buyer, again and again (claimDelayMs). The entry stays saved until it settles,
 * and the server keeps checking it too, so closing the tab loses nothing.
 */
async function followBuy(network: string, address: string, b: PendingBuy): Promise<void> {
  if (following.has(b.txid)) return;
  following.add(b.txid);
  setBuying(b.itemId, 'Confirming on Kaspa…');
  try {
    for (let i = 0; ; i++) {
      const s = useIdentity.getState().session;
      if (!s || s.address !== address) return; // signed out or another wallet: picked up again at the next sign-in
      let outcome: 'owned' | 'retry' | 'refused';
      let why = '';
      try {
        outcome = claimOutcome(await playApi.claim(s.token, b.itemId, b.txid));
      } catch (e) {
        outcome = e instanceof ApiError ? claimOutcome({ error: { status: e.status } }) : 'retry';
        why = e instanceof Error ? e.message : '';
      }
      if (outcome === 'owned') {
        dropPendingBuy(network, address, b.txid);
        toast(`${b.name} is yours`, 'good', explorer(b.txid));
        await refreshMe();
        return;
      }
      if (outcome === 'refused') {
        dropPendingBuy(network, address, b.txid);
        toast(why || 'This payment cannot buy the item.', 'bad', explorer(b.txid), 9000);
        return;
      }
      if (i === 40) toast('Still confirming. Your payment is saved: the item becomes yours by itself once Kaspa has it, even if you close this tab.', 'info', explorer(b.txid), 9000);
      await pause(claimDelayMs(i));
    }
  } finally {
    following.delete(b.txid);
    setBuying(b.itemId, null);
  }
}

/** The purchases saved in this browser and the ones the server still keeps: ask about each again (every /me refresh). */
function resumePendingBuys(): void {
  const config = configOf();
  const s = useIdentity.getState().session;
  if (!config?.shopAddress || !s) return;
  const list = loadPendingBuys(config.network, s.address);
  for (const c of useIdentity.getState().me?.pendingClaims ?? []) {
    if (list.some((x) => x.txid === c.txid)) continue;
    const name = SHOP_ITEMS.find((i) => i.id === c.itemId)?.name ?? SHOP_BUNDLES.find((x) => x.id === c.itemId)?.name ?? c.itemId;
    const b: PendingBuy = { itemId: c.itemId, name, txid: c.txid, at: c.firstAt };
    savePendingBuy(config.network, s.address, b);
    list.push(b);
  }
  for (const b of list) void followBuy(config.network, s.address, b);
}

/** Tip a racer: wallet to wallet (nothing passes through Kasseal); a toast once Kaspa accepted it. */
export async function tip(to: string, toName: string, kas: number): Promise<void> {
  let txid: string;
  try {
    const acct = await payingAccount();
    if (acct.address === to) { toast("That's you.", 'info'); return; }
    txid = await payWithWallet(acct, to, BigInt(Math.round(kas * SOMPI_PER_KAS)), useIdentity.getState().session?.token);
  } catch (e) {
    toast(e instanceof WalletProblem ? e.message : 'The tip did not go through.', 'bad');
    return;
  }
  toast(`Tip of ${kas} KAS to ${toName} sent…`, 'info', explorer(txid));
  for (let i = 0; i < 30; i++) {
    await pause(i < 10 ? 1000 : 3000);
    try {
      const st = await playApi.tx(txid);
      if (st.accepted) { toast(`Tip of ${kas} KAS to ${toName} confirmed`, 'good', explorer(txid)); return; }
    } catch { /* keep trying */ }
  }
}

/** Shop items of this network. */
export function shopItems(): ShopItem[] {
  const cfg = configOf();
  return cfg?.shopAddress ? shopItemsFor(cfg.network) : [];
}

/**
 * Everything the Shop shows (see and try on items before they are on sale): this network's items
 * plus the catalogue's other real items as previews. Test-only items stay on their test network.
 */
export function shopShowcase(): ShopItem[] {
  const cfg = configOf();
  const net = cfg?.network ?? '';
  return SHOP_ITEMS.filter((i) => !!i.earnedBy || i.networks.includes(net) || !i.id.startsWith('test-')); // earned items (Gold Seal) everywhere
}

/** Bundles the Shop shows (as items: this network's, plus real ones as previews). */
export function shopBundlesShowcase(): ShopBundle[] {
  const net = configOf()?.network ?? '';
  return SHOP_BUNDLES.filter((b) => b.networks.includes(net) || !b.id.startsWith('test-'));
}

/** Can this bundle be bought here now? */
export function bundleOnSale(b: ShopBundle): boolean {
  const cfg = configOf();
  return !!cfg?.shopAddress && shopBundlesFor(cfg.network).some((x) => x.id === b.id);
}

/** Can this item be bought here now (a shop address is set and the item is on sale on this network)? */
export function onSale(item: ShopItem): boolean {
  return shopItems().some((i) => i.id === item.id);
}

export function openTip(to: string, name: string): void {
  if (!useIdentity.getState().session) { openSignIn(); return; }
  useIdentity.setState({ tipFor: { to, name } });
}
