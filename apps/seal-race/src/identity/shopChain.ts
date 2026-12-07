/**
 * Buying through the Shop contract, behind the
 * `VITE_SEAL_RACE_SHOP_CONTRACT` switch. With it off, `store.ts` `buy` pays the shop address as today.
 *
 *   1. the price for this buyer, with the contract's own rule (shown before the wallet opens);
 *   2. build at the current Shop cell; 3. sign (one wallet window, SIGHASH_ALL|ANYONECANPAY);
 *   4. save the signed purchase in this browser; 5. submit;
 *   6. lost the Shop cell to another buyer: re-point input 0 and resubmit, no new window (a first purchase asks again);
 *   7. accepted: claim (the server reads the chain, POST /play/shop/claim) and show it with "Verify on chain".
 *
 * A reload resumes the saved purchase from step 5. Local development runs on the fake chain and the fake wallet.
 */
import { create } from 'zustand';
import { SHOP_BUNDLES, SHOP_ITEMS } from '@kasseal/seal-race-net';
import { askWallet, fakeChain } from '../chain/fakeRuntime';
import { fakeShopAdapter, LOCKER_SOMPI, PURCHASE_FEE } from '../chain/shop';
import type { LockerView, ShopTxAdapter } from '../chain/shop';
import { txbuilderShopAdapter } from '../chain/shopTxb';
import { devWalletSecret } from '../chain/devWallet';
import { toHex } from '../chain/crypto';
import { fmtKas, SOMPI_PER_KAS } from '../chain/money';
import { contractPrice, emptyOwned, itemIdsOf, ownedAfter, purchaseOf } from '../chain/shopRules';
import { xOnlyKeyOfAddress } from './kaspa';
import { useIdLite } from './lite';
import { toast, useIdentity } from './store';
import { walletBlocked } from './walletWatch';

export interface SavedPurchase {
  itemId: string;
  name: string;
  priceKas: number;
  first: boolean;
  txid: string;
  /** The signed purchase in the adapter's own (JSON-safe) form. */
  tx: unknown;
  at: number;
}

export interface Quote {
  itemId: string;
  name: string;
  priceKas: number;
  /** The first purchase opens the Locker (+2 KAS, the buyer's own). */
  first: boolean;
  feeSompi: bigint;
  totalSompi: bigint;
  fund: string;
}

export interface ShopChainState {
  /** The confirm sheet (price, fund, Locker deposit, no refunds) before the wallet opens. */
  confirm: Quote | null;
  /** The purchase in flight. */
  step: string | null;
  /** Times this purchase was re-pointed at a new Shop cell without asking the wallet again. */
  repoints: number;
  done: { itemId: string; name: string; txid: string } | null;
  problem: string | null;
  locker: LockerView | null;
  /** Item ids the Locker owns (from the chain). */
  owned: string[];
  saved: SavedPurchase | null;
  closing: boolean;
}

export const useShopChain = create<ShopChainState>(() => ({
  confirm: null, step: null, repoints: 0, done: null, problem: null, locker: null, owned: [], saved: null, closing: false,
}));

const cfg = () => useIdLite.getState().config;
const sessionOf = () => useIdentity.getState().session;
const savedKey = (network: string, owner: string): string => `sealrace.shop.pending.${network}.${owner}`;
const big = (_k: string, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v);
const unbig = (_k: string, v: unknown) => (typeof v === 'string' && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v);

type Adapter = ShopTxAdapter<unknown>;
let txbAdapter: Adapter | null = null;
/**
 * The adapter: the txbuilder one (`@kasseal/txbuilder` shop builders, the game server's cell and claim) when the
 * server runs the Shop contract; else the in-page fake (client-only dev). `setShopAdapter` overrides both.
 */
let adapterOf: (network: string) => Adapter = (network) => {
  if (cfg()?.chain?.enabled) {
    txbAdapter ??= txbuilderShopAdapter({ token: () => sessionOf()?.token ?? null, owner: () => sessionOf()?.address ?? null, walletSk: devWalletSecret }) as Adapter;
    return txbAdapter;
  }
  return fakeShopAdapter(fakeChain(network)) as Adapter;
};
/** Replace the adapter (a test; a wallet route). */
export function setShopAdapter(f: (network: string) => Adapter): void {
  adapterOf = f;
}

function ctx(): { a: Adapter; network: string; owner: string; ownerPk: string } | null {
  const c = cfg();
  const s = sessionOf();
  if (!c?.enabled || !s) return null;
  return { a: adapterOf(c.network), network: c.network, owner: s.address, ownerPk: toHex(xOnlyKeyOfAddress(s.address)) };
}

export const explorerTx = (txid: string): string | undefined => {
  const base = cfg()?.explorerTx;
  return base ? base + txid : undefined;
};

/** Read the Locker from the chain (GET /play/me's owned) and pick up a saved purchase. */
export async function refreshLocker(): Promise<void> {
  const c = ctx();
  if (!c) { useShopChain.setState({ locker: null, owned: [], saved: null }); return; }
  let locker: LockerView | null;
  try { locker = await c.a.locker(c.ownerPk); } catch { return; }
  useShopChain.setState({ locker, owned: locker ? itemIdsOf(locker.owned) : [], saved: loadSaved(c.network, c.owner) });
}

function loadSaved(network: string, owner: string): SavedPurchase | null {
  try {
    const raw = localStorage.getItem(savedKey(network, owner));
    return raw ? (JSON.parse(raw, unbig) as SavedPurchase) : null;
  } catch { return null; }
}
function save(network: string, owner: string, p: SavedPurchase | null): void {
  try {
    if (p) localStorage.setItem(savedKey(network, owner), JSON.stringify(p, big));
    else localStorage.removeItem(savedKey(network, owner));
  } catch { /* private mode: the purchase lasts this tab */ }
  useShopChain.setState({ saved: p });
}

/** The price this buyer pays, by the contract's rule, or null when there is nothing to buy. */
export async function quote(itemId: string): Promise<Quote | null> {
  const c = ctx();
  const purchase = purchaseOf(itemId);
  if (!c || !purchase) return null;
  const locker = await c.a.locker(c.ownerPk);
  const price = contractPrice(purchase, locker?.owned ?? emptyOwned(), await c.a.catalogue());
  if (price === null) return null;
  const name = SHOP_ITEMS.find((i) => i.id === itemId)?.name ?? SHOP_BUNDLES.find((b) => b.id === itemId)?.name ?? itemId;
  const first = !locker;
  const total = BigInt(price) * SOMPI_PER_KAS + (first ? LOCKER_SOMPI : 0n) + PURCHASE_FEE;
  return { itemId, name, priceKas: price, first, feeSompi: PURCHASE_FEE, totalSompi: total, fund: c.a.fundAddress() };
}

/** Buy: open the confirm sheet (nothing is built until the player presses Buy in it). */
export async function askBuy(itemId: string): Promise<void> {
  let q: Quote | null;
  try { q = await quote(itemId); } catch (e) { toast(e instanceof Error ? e.message : 'The Shop is not reachable.', 'bad'); return; }
  if (!q) { toast('This is already in your Locker.', 'info'); return; }
  useShopChain.setState({ confirm: q, problem: null, done: null, repoints: 0 });
}

export function closeConfirm(): void {
  if (useShopChain.getState().step) return;
  useShopChain.setState({ confirm: null, problem: null, done: null });
}

const short = (a: string): string => `${a.slice(0, a.indexOf(':') + 7)}…${a.slice(-4)}`;

/** Build, sign once, save, submit (re-pointing as needed), wait for Kaspa, claim. */
export async function confirmBuy(): Promise<void> {
  const c = ctx();
  const q = useShopChain.getState().confirm;
  if (!c || !q || useShopChain.getState().step) return;
  if (walletBlocked()) { toast('Your wallet switched: switch it back first. Nothing was signed.', 'bad'); return; }
  const purchase = purchaseOf(q.itemId)!;
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const locker = await c.a.locker(c.ownerPk);
      const owned = locker?.owned ?? emptyOwned();
      const catalogue = await c.a.catalogue();
      const price = contractPrice(purchase, owned, catalogue);
      if (price === null) { useShopChain.setState({ step: null, problem: 'This is already in your Locker.' }); return; }
      if (price !== q.priceKas) { useShopChain.setState({ step: null, confirm: { ...q, priceKas: price }, problem: `The price changed to ${price} KAS. Check it and press Buy again.` }); return; }
      useShopChain.setState({ step: attempt === 0 ? 'Approve the purchase in your wallet…' : 'Another buyer opened their Locker first: approve once more…', problem: null });
      const unsigned = await c.a.build({ purchase, priceKas: price, newOwned: ownedAfter(purchase, owned, catalogue), owner: c.owner, ownerPk: c.ownerPk, locker });
      const rows: [string, string][] = [['Item', q.name], ['Price', `${price} KAS to the fund`]];
      if (!locker) rows.push(['Locker deposit', `${fmtKas(LOCKER_SOMPI)} KAS (yours)`]);
      rows.push(['Network fee', `about ${fmtKas(PURCHASE_FEE)} KAS`], ['Total', `${fmtKas(BigInt(price) * SOMPI_PER_KAS + (locker ? 0n : LOCKER_SOMPI) + PURCHASE_FEE)} KAS`]);
      const signed = await c.a.sign(unsigned, { title: `Buy ${q.name}`, rows, note: 'Fake wallet: signed with SIGHASH_ALL|ANYONECANPAY, nothing leaves the fake chain.' });
      if (!signed) { useShopChain.setState({ step: null, problem: 'You closed the wallet window. Nothing was paid.' }); return; }
      const saved: SavedPurchase = { itemId: q.itemId, name: q.name, priceKas: price, first: !locker, txid: '', tx: signed, at: Date.now() };
      save(c.network, c.owner, saved);
      const r = await submitSaved(c.a, c.network, c.owner, saved);
      if (r !== 'ask-again') return;
    }
    useShopChain.setState({ step: null, problem: 'The Shop is busy right now. Try again in a moment.' });
  } catch (e) {
    useShopChain.setState({ step: null, problem: e instanceof Error ? e.message : 'The purchase did not go through.' });
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Steps 5–7 for a saved purchase (also the resume after a reload). */
async function submitSaved(a: Adapter, network: string, owner: string, p: SavedPurchase): Promise<'done' | 'ask-again' | 'failed'> {
  let tx = p.tx;
  for (let i = 0; i < 12; i++) {
    useShopChain.setState({ step: 'Sending to Kaspa…' });
    const r = await a.submit(tx);
    if (r.ok) {
      p = { ...p, tx, txid: r.txid };
      save(network, owner, p);
      return waitAccepted(a, network, owner, p);
    }
    if (r.code === 'shop-moved' && r.shopCell) {
      const moved = await a.repoint(tx, r.shopCell);
      if (!moved) { save(network, owner, null); return 'ask-again'; } // a first purchase: one more approval
      tx = moved;
      useShopChain.setState({ repoints: useShopChain.getState().repoints + 1, step: 'Another buyer was first: re-pointing your purchase (no new approval)…' });
      save(network, owner, { ...p, tx });
      await sleep(250);
      continue;
    }
    if (r.code === 'node-down') { useShopChain.setState({ step: 'Kaspa is not reachable: trying again…' }); await sleep(2_000); continue; }
    save(network, owner, null);
    useShopChain.setState({ step: null, problem: `The purchase was refused: ${r.detail} Nothing was paid.` });
    return 'failed';
  }
  useShopChain.setState({ step: null, problem: 'Still sending. Your signed purchase is saved: open the Shop again in a minute.' });
  return 'failed';
}

async function waitAccepted(a: Adapter, network: string, owner: string, p: SavedPurchase): Promise<'done' | 'ask-again' | 'failed'> {
  useShopChain.setState({ step: 'Confirming on Kaspa…' });
  for (let i = 0; i < 120; i++) {
    const st = await a.status(p.txid);
    if (st === 'accepted') {
      save(network, owner, null);
      await refreshLocker();
      useShopChain.setState({ step: null, done: { itemId: p.itemId, name: p.name, txid: p.txid } });
      toast(`${p.name} is yours, on chain`, 'good', explorerTx(p.txid));
      return 'done';
    }
    if (st === 'dropped' || st === 'unknown') {
      // never landed: the same signed purchase goes out again (the saved copy is still good)
      return submitSaved(a, network, owner, { ...p, txid: '' });
    }
    await sleep(500);
  }
  useShopChain.setState({ step: null, problem: 'Still confirming. The purchase is saved and resumes when you open the Shop again.' });
  return 'failed';
}

let resuming = false;
/** A reload with a saved purchase: carry on from the submit (no wallet window). */
export async function resumeSaved(): Promise<void> {
  const c = ctx();
  if (!c || resuming || useShopChain.getState().step) return;
  const p = loadSaved(c.network, c.owner);
  if (!p) return;
  resuming = true;
  useShopChain.setState({ confirm: { itemId: p.itemId, name: p.name, priceKas: p.priceKas, first: p.first, feeSompi: PURCHASE_FEE, totalSompi: 0n, fund: c.a.fundAddress() }, saved: p, problem: null, done: null });
  try {
    if (p.txid && (await c.a.status(p.txid)) === 'accepted') await waitAccepted(c.a, c.network, c.owner, p);
    else await submitSaved(c.a, c.network, c.owner, p);
  } finally {
    resuming = false;
  }
}

/** Close Locker: the 2 KAS back to the player, the items given up on chain. Behind a confirm in the UI. */
export async function closeLocker(): Promise<void> {
  const c = ctx();
  const locker = useShopChain.getState().locker;
  if (!c || !locker) return;
  if (walletBlocked()) { toast('Your wallet switched: switch it back first. Nothing was signed.', 'bad'); return; }
  useShopChain.setState({ closing: true });
  try {
    const ok = await askWallet({ title: 'Close your Locker', rows: [['Back to you', `${fmtKas(locker.value - 1_000_000n)} KAS`], ['Items given up', String(itemIdsOf(locker.owned).length)]], note: 'Fake wallet (local development). This cannot be undone.', approve: 'Sign' });
    if (!ok) return;
    const r = await c.a.submit(await c.a.buildClose(locker, c.owner));
    if (!r.ok) { toast(`Close did not go through: ${r.detail}`, 'bad'); return; }
    toast('Locker closed: your 2 KAS deposit is on its way back', 'info', explorerTx(r.txid));
    useShopChain.setState({ locker: null, owned: [] });
  } finally {
    useShopChain.setState({ closing: false });
  }
}

export { short as shortAddr };
