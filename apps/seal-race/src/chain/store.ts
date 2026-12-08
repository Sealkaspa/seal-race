/**
 * Race on Kaspa in the tab: the deposit and its coins, the session
 * key, the move recorder (every move its own transaction, the server's fallback windows), chat records with their
 * dots, emote records with their "on Kaspa" tick, and the refund paths (Withdraw, Top up, the day-old rotation, "Get it back now"). Loaded only when the
 * on-chain switch is on.
 *
 * Where transactions go (`backend.ts`): the game server (its `/play/deposit*` routes, `chainTx` on the socket, its
 * node: locally the server's fake node) when the server's chain is on; else the in-page fake chain (client-only
 * dev). Every transaction is the shared library's (`build.ts`), checked by the server or the fake with
 * `checkDepositSpend`.
 *
 * A deposit is up to 3 coins at one address: one coin records about once every 1.1 s (a child
 * cannot be accepted in the same block as its parent), so each move goes out from the next free coin.
 *
 * Nothing here blocks a race: presses are copied into the batcher, which a timer outside the frame loop polls; a
 * signature is ~2 ms; a slow or down node only delays the chip and the dots.
 */
import type { ChatLine, DepositWire, RaceChainWire, ServerMsg, WireInput } from '@kasseal/seal-race-net';
import { decodeAddress } from '../../../../packages/txbuilder/src/wallet/address.ts';
import type { Ack, BackendEvent, ChainBackend, OpenCoin, OtherDeposit } from './backend.ts';
import { FakeBackend, FundPaidError, openCoinsOf, ServerBackend } from './backend.ts';
import { Batcher } from './batcher.ts';
import type { Batch } from './batcher.ts';
import { recordTx, withdrawTx } from './build.ts';
import type { DepositCoin, DepositState } from './build.ts';
import { encodeBatch, encodeChat, raceIdBytes } from './codec.ts';
import { DEPOSITS_OPEN_MAX, emotesPayloadFor } from '@kasseal/seal-race-net/chain';
import { emoteAction, nextEmoteRecord } from './emoteRecords.ts';
import type { QueuedEmote } from './emoteRecords.ts';
import { CoinPool } from './coin.ts';
import type { CoinChain } from './coin.ts';
import { fromHex, newSecretKey, randomBytes, toHex, xOnlyPublicKey } from './crypto.ts';
import { devWalletSecret } from './devWallet.ts';
import { askWallet } from './fakeRuntime.ts';
import type { PlayIntent } from './hooks.ts';
import {
  canRace, canRecord, coinsFor, depositFitOf, depositPlan, EXPIRY_DAA, fmtKas, raceMsLeft, racesLeft, RECORD_FEE, RETIRE_BEFORE_DAA, spendableOf, WITHDRAW_FEE, windowFor,
} from './money.ts';
import { claimTab, clearDeposit, dropParked, loadDeposit, loadParked, loadTotals, parkDeposit, releaseTab, saveDeposit, saveTotals } from './session.ts';
import { recoverAction, returnsInMs, walletSentNothing } from './recover.ts';
import { raceGate, shouldRevive } from './raceGate.ts';
import type { DepositRecord } from './session.ts';
import { depositCanRace, emitLanding, markEmoteLanded, ownSendDrop, ownSendStarted, ownSendUpdate, spendBlockNow, useChain } from './state.ts';
import type { CardState, DepositView, OtherDepositView, RaceChain } from './state.ts';
import { liveRace, sendNet, useNet } from '../net/store';
import { useIdentity } from '../identity/store';
import type { WalletAccount } from '../identity/wallets';
import { confirmWallet } from '../identity/wallets';
import { walletBlocked } from '../identity/walletWatch';

export { useChain, depositCanRace } from './state.ts';
export type { CardState, ChainState, DepositView, Dot, DotState, OtherDepositView, RaceChain } from './state.ts';

// ------------------------------------------------------------------ environment

export interface ChainEnv {
  network: string;
  owner: string;
  explorerTx: string;
  /** The game server runs Race on Kaspa (`/play/config` chain.enabled): its node, else the in-page fake. */
  server: boolean;
  sponsorOffer?: boolean;
  toast(text: string, kind?: 'info' | 'good' | 'bad', href?: string, ms?: number): void;
  /** Carry on with what the player pressed before the card (Quick Race, Create room, Join). */
  resume(intent: PlayIntent): void;
  /** Open the sign-in (no session yet). */
  signIn(): void;
}

type ChatBuild = { kind: 0; text: string } | { kind: 1 | 2; id: number };
type Meta = { kind: 'batch'; race: number; batch: Batch } | { kind: 'chat'; line: number; build: ChatBuild; seq: number } | { kind: 'emote'; room: string; list: QueuedEmote[] }
  | { kind: 'funding' } | { kind: 'refund' };

let env: ChainEnv | null = null;
let backend: ChainBackend | null = null;
let unsub: (() => void) | null = null;
let record: DepositRecord | null = null;
let state: DepositState | null = null;
let sk: Uint8Array | null = null;
let pool: CoinPool<Meta> | null = null;

export const explorerOf = (txid: string | null | undefined): string | undefined => (txid && env?.explorerTx ? env.explorerTx + txid : undefined);
const ownerPkOf = (address: string): Uint8Array => decodeAddress(address).payload;
const walletAccount = (): WalletAccount | null => {
  const s = useIdentity.getState().session;
  return s ? { wallet: s.wallet, address: s.address, ...(env ? { network: env.network } : {}) } : null;
};

/**
 * A wallet switched under the session (another account or network: identity/walletWatch.ts): nothing is signed or
 * recorded until it is back. Looks at the wallet again (no window) before a wallet step; the overlay says what to do.
 */
async function walletOk(): Promise<boolean> {
  const s = useIdentity.getState().session;
  if (!s || !env) return !walletBlocked();
  try { await confirmWallet(s.wallet, s.address, env.network); return true; } catch { return false; }
}

/** Signed in (or switched account): pick up this browser's deposit, look for one on another device, hook into the game. */
export function startChain(e: ChainEnv): void {
  const same = useChain.getState().owner === e.owner && backend !== null && backend.kind === (e.server ? 'server' : 'fake');
  env = e;
  if (!same) {
    unsub?.();
    backend = e.server ? new ServerBackend(e.network, { token: () => useIdentity.getState().session?.token ?? null, send: sendNet }) : new FakeBackend(e.network);
    unsub = backend.on(onEvent);
  }
  useChain.setState({
    network: e.network, owner: e.owner, explorerTx: e.explorerTx, problem: null, sponsorOffer: !!e.sponsorOffer, route: backend!.kind,
    ...(same ? {} : { deposit: null, race: null, dots: {}, elsewhere: [], totals: loadTotals(e.network, e.owner) }),
  });
  catchUpRace();
  if (!same) {
    void resumeDeposit();
    // while the tab is open: a paid deposit the server has not recorded yet is tried again, and the other deposits'
    // amounts and return times stay current (no reload needed)
    if (retryTimer) clearInterval(retryTimer);
    retryTimer = setInterval(() => { void recoverLoose(); }, RETRY_MS);
  }
}

const RETRY_MS = 30_000;
let retryTimer: ReturnType<typeof setInterval> | null = null;

// the session's totals survive a reload of this tab
useChain.subscribe((s, p) => { if (s.totals !== p.totals && env && s.owner === env.owner) saveTotals(env.network, env.owner, s.totals); });

/** Signed out: forget the deposit in memory (the key stays in this browser for the next sign-in). */
export function stopChain(): void {
  if (env) releaseTab(env.owner);
  if (retryTimer) clearInterval(retryTimer);
  retryTimer = null;
  record = null; sk = null; pool = null; state = null; batcher = null;
  useChain.setState({ owner: null, deposit: null, card: null, race: null, elsewhere: [], otherTab: false, walletCoins: null });
}

/** The server's sponsor offer changed (`GET /play/me`). */
export function setSponsorOffer(on: boolean): void {
  useChain.setState({ sponsorOffer: on && !record });
}

const stateOf = (r: DepositRecord): DepositState => ({ sessionKey: fromHex(r.sessionPk), ownerPk: fromHex(r.ownerPk), depositId: fromHex(r.nonce), expiryDaa: BigInt(r.expiryDaa) });

/**
 * Pick up a deposit record this browser holds the key for (`recover.ts` decides): adopted (this tab races with it),
 * kept (not settled yet: tried again later, the key stays), or gone (closed, or surely refunded: the key is dropped).
 * With `play` false an open one is only checked, not adopted (a deposit kept aside while another is in use).
 */
async function pickUp(r: DepositRecord, play: boolean): Promise<'adopted' | 'open' | 'kept' | 'gone'> {
  const b = backend;
  if (!env || !b || (r.backend ?? 'fake') !== b.kind) return 'kept';
  if (!(b instanceof ServerBackend)) {
    // the in-page fake chain: the coins are followed by outpoint
    if (r.phase) return recoverAction(r, null, Date.now()) === 'drop' ? 'gone' : 'kept';
    const open = await b.coins(stateOf(r), r.address, r.coins ?? [`${r.fundingTxid}:0`]);
    if (!open.length) return 'gone';
    if (!play) return 'open';
    saveDeposit(r);
    adopt(r, open);
    return 'adopted';
  }
  let wire = (await b.list()).find((x) => x.address === r.address) ?? null;
  let act = recoverAction(r, wire?.state ?? null, Date.now());
  let found = false;
  if (act === 'drop') return 'gone';
  if (act === 'wait') return 'kept';
  if (act === 'find') {
    // the wallet gave no txid (it failed or answered oddly after it may have sent): the server looks at the address
    if (useChain.getState().step) return 'kept'; // a deposit in progress: look next time
    let f: { txid: string; deposit: DepositWire } | null;
    try { f = await b.find(stateOf(r)); } catch { return 'kept'; }
    if (!f) return 'kept';
    wire = f.deposit;
    act = 'register'; // recorded by the server just now: kept aside or adopted below like a fresh registration
    found = true;
    r = { ...r, fundingTxid: f.txid, coins: (wire.coins ?? []).map((c) => c.coin) };
    delete r.phase;
    if (wire.state === 'refunded' || wire.state === 'swept') return 'gone';
    if (wire.state !== 'live' && wire.state !== 'pending') return 'kept';
  } else if (r.phase === 'paying' && wire) {
    // found earlier (another tab, or a find whose answer was lost): a normal deposit from now on
    r = { ...r, coins: (wire.coins ?? []).map((c) => c.coin) };
    delete r.phase;
  }
  if (act === 'register' && !found) {
    // idempotent per payment on the server: a lost answer, a server that was down, or a late payment
    try { wire = await b.register(stateOf(r), r.fundingTxid); } catch { return 'kept'; }
    if (wire.state === 'refunded' || wire.state === 'swept') return 'gone';
    if (wire.state !== 'live' && wire.state !== 'pending') return 'kept';
    if (r.phase) {
      const fixed: DepositRecord = { ...r };
      delete fixed.phase;
      r = fixed;
    }
  }
  if (!wire) return 'kept';
  const open = openCoinsOf(wire, stateOf(r));
  if (!open.length) return wire.state === 'pending' ? 'kept' : 'gone';
  if (!play) {
    if (act === 'register') {
      parkDeposit(r); // recorded now: no need to register it again
      // a first registration becomes the server's active deposit: the one in play here says it is still the one
      if (record) void b.use(record.address).catch(() => {});
    }
    return 'open';
  }
  saveDeposit(r);
  adopt(r, open);
  void b.use(r.address).catch(() => { /* the server falls back to the newest deposit; the next visit says it again */ });
  return 'adopted';
}

let recovering: Promise<void> | null = null;

async function resumeDeposit(): Promise<void> {
  if (!env || !backend) return;
  const otherTab = !claimTab(env.owner);
  useChain.setState({ otherTab });
  if (!otherTab) await recoverLoose();
  else void findElsewhere();
  void checkExpiry();
}

/**
 * The saved deposit (if this tab does not play with one yet) and the ones kept aside: register what is paid but not
 * recorded, adopt what is open, drop what is closed. On every visit and every half minute while the tab is open.
 */
function recoverLoose(): Promise<void> {
  recovering ??= (async () => {
    try {
      if (!env || useChain.getState().otherTab) return;
      const e = env;
      // a deposit that was waiting (paid, not recorded; or kept aside) and is now in play
      let waited = false;
      if (!record) {
        const saved = loadDeposit(e.network, e.owner);
        if (saved) {
          const res = await pickUp(saved, true).catch(() => 'kept' as const);
          if (res === 'gone') clearDeposit(e.network, e.owner);
          waited = res === 'adopted' && saved.phase === 'unregistered';
        }
      }
      for (const p of loadParked(e.network, e.owner)) {
        if (record?.address === p.address) { dropParked(e.network, e.owner, p.address); continue; }
        // nothing in play here: an open deposit kept aside becomes this tab's again; a record still waiting in the
        // saved slot is kept aside in its place first (the slot holds the deposit in play)
        const play = !record;
        if (play) {
          const waiting = loadDeposit(e.network, e.owner);
          if (waiting && waiting.address !== p.address) { parkDeposit(waiting); clearDeposit(e.network, e.owner); }
        }
        const res = await pickUp(p, play).catch(() => 'kept' as const);
        if (res === 'gone' || res === 'adopted') dropParked(e.network, e.owner, p.address);
        if (res === 'adopted') waited = true;
      }
      // a deposit that was waiting is in play now (no reload): the card's "not recorded yet" is over
      const s = useChain.getState();
      if (waited && record && pool && !s.step) {
        if (s.card?.mode === 'deposit') {
          useChain.setState({ card: null, problem: null });
          if (s.card.then) e.resume(s.card.then);
        } else if (s.problem) useChain.setState({ problem: null });
        if (s.owner === e.owner && env === e) e.toast(`Your deposit of ${fmtKas(pool.value)} KAS is recorded · racing on Kaspa`, 'good');
      }
      await findElsewhere();
    } finally {
      recovering = null;
    }
  })();
  return recovering;
}

async function findElsewhere(): Promise<void> {
  if (!env || !backend) return;
  const e = env;
  try {
    const list: OtherDeposit[] = await backend.elsewhere(e.owner, record?.address ?? null);
    const daa = list.length ? await backend.daa() : 0n;
    const held = new Set(loadParked(e.network, e.owner).map((p) => p.address));
    const saved = loadDeposit(e.network, e.owner);
    if (saved) held.add(saved.address);
    const now = Date.now();
    const view: OtherDepositView[] = list.map((o) => ({ address: o.address, value: o.value, returnsAt: now + returnsInMs(o.expiryDaa, daa), held: held.has(o.address) }));
    useChain.setState({ elsewhere: view });
  } catch { /* fine: tried again in half a minute */ }
}

function adopt(r: DepositRecord, open: readonly OpenCoin[], pendingFunding?: string): void {
  record = r;
  state = stateOf(r);
  sk = fromHex(r.sessionSk);
  pool = new CoinPool<Meta>(open.map((o) => o.coin), open.map((o) => o.slot));
  pool.chains.forEach((c, i) => {
    if (pendingFunding || !open[i]!.accepted) c.push(pendingFunding ?? c.head.outpoint.txid, c.head, 0n, Date.now(), { kind: 'funding' });
  });
  useChain.setState({ sponsorOffer: false });
  showDeposit(pendingFunding || open.some((o) => !o.accepted) ? 'pending' : 'live');
  catchUpRace();
  reviveRace();
}

function showDeposit(st?: 'pending' | 'live'): void {
  if (!record || !pool) { useChain.setState({ deposit: null }); return; }
  const prev = useChain.getState().deposit;
  const view: DepositView = {
    address: record.address, value: pool.value, values: pool.values(), state: st ?? prev?.state ?? 'pending', expiryDaa: record.expiryDaa, fundingTxid: record.fundingTxid,
    ...(record.sponsored ? { sponsored: true } : {}),
  };
  useChain.setState({ deposit: view });
}

// ------------------------------------------------------------------ the card, deposit, top up

/** Open the deposit card (Quick Race / Create / Join without a deposit, or "Top up"). */
export function openCard(mode: CardState['mode'], then: PlayIntent | null = null): void {
  useChain.setState({ card: { mode, then }, problem: null });
  void readWalletCoins();
}

/**
 * The wallet's coins, for the card's check that the wallet can build the payment (`depositFitOf`): a real wallet only
 * (it picks its own coins; the stand-in wallet's funding is built here). null when unknown: nothing is checked.
 */
async function readWalletCoins(): Promise<bigint[] | null> {
  const b = backend;
  if (!(b instanceof ServerBackend) || devWalletSecret()) { useChain.setState({ walletCoins: null }); return null; }
  const coins = await b.walletCoins().catch(() => null);
  if (backend === b) useChain.setState({ walletCoins: coins });
  return coins;
}

export function closeCard(): void {
  if (useChain.getState().step) return;
  useChain.setState({ card: null, problem: null });
}

async function expiryNow(): Promise<bigint> {
  if (backend instanceof ServerBackend) return backend.expiry();
  return (await backend!.daa()) + BigInt(EXPIRY_DAA);
}

/** The card's button: (top up: refund the old coins first, no prompt) then one wallet window for the new deposit. */
export async function deposit(amount: bigint): Promise<void> {
  if (!env || !backend || useChain.getState().step) return;
  if (!(await walletOk())) return;
  const b = backend;
  const e = env;
  const card = useChain.getState().card;
  try {
    if (record && pool) {
      useChain.setState({ step: 'Refunding your old deposit…' });
      await withdraw(true);
    }
    // BEFORE any wallet window: a deposit this browser saved earlier and does not play with yet is picked up first (it
    // may be open, or paid and waiting for the server); if it cannot be yet, it is kept aside with its key, never lost.
    // Deposits in other browsers are never in the way (each browser races on its own); only the server's limit is.
    useChain.setState({ step: 'Checking your deposits…', problem: null });
    const saved = loadDeposit(e.network, e.owner);
    if (saved && saved.address !== record?.address) {
      const res = await pickUp(saved, true).catch(() => 'kept' as const);
      if (res === 'adopted') {
        useChain.setState({ step: null, card: null });
        e.toast(`Picked up your deposit of ${fmtKas(pool?.value ?? 0n)} KAS from earlier · nothing new paid`, 'good');
        if (card?.then) e.resume(card.then);
        return;
      }
      if (res !== 'gone') parkDeposit(saved);
      clearDeposit(e.network, e.owner);
    }
    if (b instanceof ServerBackend) {
      const open = (await b.list().catch(() => [])).filter((x) => x.state === 'live' || x.state === 'pending' || x.state === 'closing');
      if (open.length >= DEPOSITS_OPEN_MAX) {
        useChain.setState({ step: null, problem: `You have ${open.length} deposits open, the most at once. Withdraw one, or wait: each comes back to your wallet by itself 24 h after it was made. Nothing new is paid.` });
        void findElsewhere();
        return;
      }
    }
    const walletSk = devWalletSecret();
    if (b instanceof ServerBackend && !walletSk) {
      // never open the wallet for a payment it cannot build: its coins as they are now (the card's view may be old)
      const fit = depositFitOf(await readWalletCoins(), amount);
      if (fit) {
        useChain.setState({ step: null, problem: `${fit.text} Nothing was sent.` });
        return;
      }
    }
    useChain.setState({ step: 'Approve the deposit in your wallet…', problem: null });
    const sessionSk = newSecretKey();
    const st: DepositState = { sessionKey: xOnlyPublicKey(sessionSk), ownerPk: ownerPkOf(e.owner), depositId: randomBytes(16), expiryDaa: await expiryNow() };
    // a real extension pays with its ordinary send (one coin); the stand-in wallet signs a funding of up to 3 coins
    const plan = depositPlan(amount);
    const coins = b.kind === 'server' && !walletSk ? 1 : coinsFor(amount);
    if (walletSk || b.kind === 'fake') {
      const ok = await askWallet({
        title: 'Deposit to Race on Kaspa',
        rows: [['To', 'your RaceDeposit contract'], ['Amount', `${fmtKas(amount)} KAS in ${coins} ${coins === 1 ? 'coin' : 'coins'}`], ['Network fee', `about ${fmtKas(plan.fee)} KAS`], ['Total', `${fmtKas(amount + plan.fee)} KAS`]],
        note: b.kind === 'server' ? 'Fake wallet: signed with its test key, sent to the local game server\'s fake node.' : 'Fake wallet: nothing leaves the fake chain.',
        approve: 'Approve',
      });
      if (!ok) { useChain.setState({ step: null, problem: 'You closed the wallet window.' }); return; }
    }
    const { depositAddress } = await import('@kasseal/seal-race-net/chain');
    const base: DepositRecord = {
      sessionPk: toHex(st.sessionKey), ownerPk: toHex(st.ownerPk), nonce: toHex(st.depositId), expiryDaa: Number(st.expiryDaa),
      network: e.network, owner: e.owner, sessionSk: toHex(sessionSk), address: depositAddress(st, e.network), fundingTxid: '', amount: amount.toString(), createdMs: Date.now(),
      coins: [], backend: b.kind, phase: 'paying',
    };
    // the key is kept BEFORE the wallet opens: whatever happens next, a paid deposit can always be withdrawn or refunded
    saveDeposit(base);
    let paid: { txid: string; coins: DepositCoin[] };
    try {
      paid = await b.fund({ state: st, amount, coins, owner: e.owner, walletSk, account: walletAccount() });
    } catch (err) {
      // paid but not recorded: kept with its key, registered again within half a minute (and on every visit)
      if (err instanceof FundPaidError) saveDeposit({ ...base, fundingTxid: err.txid, coins: [`${err.txid}:0`], phase: 'unregistered' });
      else if (walletSentNothing(err)) clearDeposit(e.network, e.owner); // the wallet clearly did not pay (closed, refused, wrong network)
      else {
        // the wallet may have sent it (an error after broadcasting, an answer without a txid): the key stays ('paying')
        // and the deposit's address is looked at in a couple of minutes, so a payment that went out is found and
        // recorded (race, Withdraw, or the 24 h refund) instead of being lost with its key
        saveDeposit(base);
        throw new Error(`${err instanceof Error ? err.message : 'The wallet did not answer.'} If your wallet sent the deposit anyway, it is found by itself in a few minutes; nothing is lost.`);
      }
      throw err;
    }
    const rec: DepositRecord = { ...base, fundingTxid: paid.txid, coins: paid.coins.map((c) => `${c.outpoint.txid}:${c.outpoint.index}`) };
    delete rec.phase;
    saveDeposit(rec);
    adopt(rec, paid.coins.map((coin, slot) => ({ coin, slot, accepted: false })), paid.txid);
    useChain.setState({ step: null, card: null });
    void findElsewhere();
    e.toast(`Deposited ${fmtKas(amount)} KAS · racing on Kaspa`, 'good', explorerOf(paid.txid));
    // the player is queued at once: nothing waits for the deposit to confirm
    if (card?.then) e.resume(card.then);
  } catch (err) {
    useChain.setState({ step: null, problem: err instanceof Error ? err.message : 'The deposit did not go through.' });
  }
}

/** The sponsored first race: the sponsor pays one coin for this address; every way out goes back to it. */
export async function sponsorFirst(): Promise<void> {
  if (!env || !backend?.sponsored || useChain.getState().step) return;
  if (!(await walletOk())) return;
  const e = env;
  const card = useChain.getState().card;
  try {
    useChain.setState({ step: 'Setting up your free race…', problem: null });
    const sessionSk = newSecretKey();
    const depositId = randomBytes(16);
    const w = await backend.sponsored(toHex(xOnlyPublicKey(sessionSk)), toHex(depositId));
    const ownerPk = w.ownerPk ?? '';
    const rec: DepositRecord = {
      sessionPk: toHex(xOnlyPublicKey(sessionSk)), ownerPk, nonce: toHex(depositId), expiryDaa: Number(w.expiryDaa), network: e.network, owner: e.owner,
      sessionSk: toHex(sessionSk), address: w.address, fundingTxid: (w.coin ?? ':').split(':')[0]!, amount: w.valueSompi, createdMs: Date.now(),
      coins: [w.coin ?? ''], backend: 'server', sponsored: true,
    };
    // a record still waiting in the slot (paid, not recorded yet) is kept aside with its key, never overwritten
    const waiting = loadDeposit(e.network, e.owner);
    if (waiting && waiting.address !== rec.address) parkDeposit(waiting);
    saveDeposit(rec);
    const st = stateOf(rec);
    const [txid, index] = (w.coin ?? ':0').split(':');
    adopt(rec, [{ coin: { outpoint: { txid: txid!, index: Number(index) }, value: BigInt(w.valueSompi), state: st }, slot: 0, accepted: w.state === 'live' }]);
    useChain.setState({ step: null, card: null, sponsorOffer: false });
    e.toast('Your first race is on us · it goes on Kaspa', 'good');
    if (card?.then) e.resume(card.then);
  } catch (err) {
    useChain.setState({ step: null, sponsorOffer: false, problem: err instanceof Error ? err.message : 'No free race right now.' });
  }
}

/** Withdraw rest: one session-signed transaction per coin, the whole remainder to the player's address (one action). */
export async function withdraw(quiet = false): Promise<void> {
  if (!env || !backend || !record || !pool || !sk) return;
  if (!(await walletOk())) { if (quiet) throw new Error('Your wallet switched: nothing was signed.'); return; }
  const e = env;
  const b = backend;
  const open = pool.chains.filter((c) => !c.closed);
  let back = 0n;
  let lastTxid: string | undefined;
  const fails: string[] = [];
  for (const c of open) {
    const t = withdrawTx(c.head, sk);
    const r = await b.send('refund', t.tx, {});
    if (r.ok) { c.close(); back += t.value; lastTxid = r.txid; } else fails.push(r.detail);
  }
  if (fails.length) {
    showDeposit();
    const msg = fails.some((f) => /node|offline|connect/i.test(f)) ? 'Kaspa is not reachable right now. Your deposit is safe: try Withdraw again in a moment.' : `Withdraw did not go through: ${fails[0]}`;
    if (quiet) throw new Error(msg);
    e.toast(msg, 'bad');
    return;
  }
  forget();
  const t = useChain.getState().totals;
  const em = t.emotes > 0 ? `, ${t.emotes} ${t.emotes === 1 ? 'emote' : 'emotes'}` : '';
  if (!quiet) e.toast(`Refunded ${fmtKas(back)} KAS · this session: ${t.races} ${t.races === 1 ? 'race' : 'races'} on Kaspa${em}, ${fmtKas(t.fees)} KAS to miners`, 'good', explorerOf(lastTxid), 9000);
}

function forget(): void {
  if (env) clearDeposit(env.network, env.owner);
  record = null; sk = null; pool = null; state = null;
  useChain.setState({ deposit: null });
}

/** "Get it back now": a deposit this browser has no key for, back to the owner, coin by coin, as one approval (reclaim). */
export async function reclaimElsewhere(address: string): Promise<void> {
  const el = useChain.getState().elsewhere.find((o) => o.address === address);
  if (!env || !backend || !el) return;
  if (!(await walletOk())) return;
  const walletSk = devWalletSecret();
  if (walletSk || backend.kind === 'fake') {
    const ok = await askWallet({
      title: 'Get your deposit back',
      rows: [['Deposit', `${fmtKas(el.value)} KAS`], ['Back to', `${env.owner.slice(0, 16)}…${env.owner.slice(-6)}`], ['Network fee', `about ${fmtKas(WITHDRAW_FEE)} KAS per coin, from your wallet`]],
      note: 'Fake wallet: your wallet signs only its own coins; the contract sends the whole deposit back to you.',
      approve: 'Sign',
    });
    if (!ok) return;
  }
  try {
    const r = await backend.reclaim(env.owner, el.address, walletSk);
    env.toast(`Got back ${fmtKas(r.value)} KAS from your other device`, 'good', explorerOf(r.txids.at(-1)));
    useChain.setState({ elsewhere: useChain.getState().elsewhere.filter((o) => o.address !== address) });
  } catch (err) {
    env.toast(`That did not go through: ${err instanceof Error ? err.message : 'refused'}`, 'bad');
  }
}

/** Withdraw a deposit kept aside in this browser (its key is here): every coin back to the wallet, no approval. */
export async function withdrawKept(address: string): Promise<void> {
  if (!env || !backend) return;
  if (!(await walletOk())) return;
  const e = env;
  const b = backend;
  const r = [...loadParked(e.network, e.owner), loadDeposit(e.network, e.owner)].find((x) => x?.address === address && x.address !== record?.address);
  if (!r) return;
  try {
    const st = stateOf(r);
    let open: OpenCoin[];
    if (b instanceof ServerBackend) {
      const w = (await b.list()).find((x) => x.address === address && (x.state === 'live' || x.state === 'pending'));
      open = w ? openCoinsOf(w, st) : [];
    } else open = await b.coins(st, r.address, r.coins ?? [`${r.fundingTxid}:0`]);
    const key = fromHex(r.sessionSk);
    let back = 0n;
    let lastTxid: string | undefined;
    for (const o of open) {
      const t = withdrawTx(o.coin, key);
      const a = await b.send('refund', t.tx, {});
      if (!a.ok) throw new Error(/node|offline|connect/i.test(a.detail) ? 'Kaspa is not reachable right now; try again in a moment' : a.detail);
      back += t.value;
      lastTxid = a.txid;
    }
    dropParked(e.network, e.owner, address);
    if (loadDeposit(e.network, e.owner)?.address === address) clearDeposit(e.network, e.owner);
    useChain.setState({ elsewhere: useChain.getState().elsewhere.filter((o) => o.address !== address) });
    e.toast(`Refunded ${fmtKas(back)} KAS to your wallet`, 'good', explorerOf(lastTxid));
  } catch (err) {
    e.toast(`Withdraw did not go through: ${err instanceof Error ? err.message : 'refused'}`, 'bad');
  }
}

/** The tab stops using a deposit 1 h before it expires: at a lobby moment it refunds it and asks for a new one. */
export async function checkExpiry(): Promise<void> {
  if (!env || !backend || !record || !pool) return;
  const s = useChain.getState();
  if (s.race && !s.race.ended) return;
  let daa: bigint;
  try { daa = await backend.daa(); } catch { return; }
  if (!record || daa < BigInt(record.expiryDaa - RETIRE_BEFORE_DAA)) return;
  const value = pool.value;
  void withdraw(true).then(() => {
    env?.toast(`Your deposit is a day old: refunded about ${fmtKas(value)} KAS · Deposit again to race`, 'info', undefined, 9000);
  }, () => { /* tried again at the next lobby moment */ });
}

// ------------------------------------------------------------------ the node's answers

let nodeDownUntil = 0;
/** Records the node or server REFUSED (not node-down): a refused line is not sent again, a refused batch backs off. */
const refusedTx = new Set<string>();
/** Refusals in a row (reset by an accepted record): the resend waits longer each time and stops after a few. */
let refusalStreak = 0;
const MAX_REFUSALS = 5;
/** Chat line seq (`room:seq`) → line id, for every player's dot. */
const lineOfSeq = new Map<string, number>();
/** Records already counted in the race line and the session's fees (a lost one is taken off again). */
const counted = new Set<string>();

function sendTx(kind: 'batch' | 'chat' | 'emote', c: CoinChain<Meta>, payload: Uint8Array, meta: Meta, extra: { race?: number; seq?: number }): string | null {
  const t = recordTx(c.head, payload, sk!, lane || undefined);
  // the record is chained at once (nothing waits): a refusal drops it and what chained on it, as a lost record
  c.push(t.txid, t.next, t.fee, Date.now(), meta);
  const done = (a: Ack) => {
    if (a.ok) return;
    if (a.code === 'node-down') nodeDownUntil = Date.now() + 3_000;
    else refusedTx.add(t.txid);
    onEvent({ type: 'dropped', txid: t.txid, detail: a.detail });
  };
  const r = backend!.send(kind, t.tx, extra);
  if (r instanceof Promise) void r.then(done);
  else done(r);
  return pool?.chainOf(t.txid) ? t.txid : null;
}

function onEvent(e: BackendEvent): void {
  if (e.type === 'landed-emotes') {
    // anyone's emote record in this room landed: the small "on Kaspa" tick on that player's emote
    markEmoteLanded(e.from, e.txid, e.ms, e.seqs.length);
    return;
  }
  if (e.type === 'landed-line') {
    const room = useNet.getState().room?.code ?? '';
    const id = lineOfSeq.get(`${room}:${e.seq}`);
    if (id !== undefined) useChain.setState({ dots: { ...useChain.getState().dots, [id]: { state: 'landed', txid: e.txid, ms: e.ms, at: Date.now() } } });
    return;
  }
  if (!pool) return;
  if (e.type === 'accepted') {
    const landed = pool.chains.flatMap((c) => c.accepted(e.txid));
    if (landed.length === 0) return;
    refusalStreak = 0;
    // a record landed, so its parents did: the deposit's funding (one transaction for every coin) is accepted too
    if (record) for (const c of pool.chains) c.accepted(record.fundingTxid);
    const dots = { ...useChain.getState().dots };
    let race = useChain.getState().race;
    const now = Date.now();
    const moments: Parameters<typeof emitLanding>[0][] = [];
    let emotes = 0;
    for (const p of landed) {
      if (p.meta.kind === 'emote') {
        emotes += p.meta.list.length;
        moments.push({ kind: 'emote', ms: e.ms, fee: p.fee, moves: 0, txid: p.txid });
        settleEmoteNote(p.meta.room, p.meta.list, { state: 'landed', fee: p.fee, ms: e.ms, txid: p.txid });
        // the server's room message draws everyone's tick; the in-page fake chain has no server: draw your own here
        if (backend?.kind === 'fake') markEmoteLanded(useNet.getState().me?.id ?? 'local', p.txid, e.ms, p.meta.list.length);
      }
      if (p.meta.kind === 'chat') {
        dots[p.meta.line] = { state: 'landed', txid: p.txid, ms: e.ms, at: now };
        moments.push({ kind: 'chat', ms: e.ms, fee: p.fee, moves: 0, txid: p.txid });
        settleChatNote(p.meta.line, { state: 'landed', fee: p.fee, ms: e.ms, txid: p.txid });
      }
      if (p.meta.kind === 'batch' && race && p.meta.race === race.id) {
        race = { ...race, landed: race.landed + 1, msSum: race.msSum + e.ms, lastMs: e.ms, landedFee: race.landedFee + p.fee, bestMs: race.bestMs === null ? e.ms : Math.min(race.bestMs, e.ms) };
        moments.push({ kind: 'move', ms: e.ms, fee: p.fee, moves: p.meta.batch.moves.length, txid: p.txid });
      }
    }
    const tl = useChain.getState().totals;
    useChain.setState({ dots, race: race ? { ...race, delayed: delayedNow() } : race, ...(emotes ? { totals: { ...tl, emotes: tl.emotes + emotes } } : {}) });
    showDeposit('live');
    for (const m of moments) emitLanding(m);
    return;
  }
  // dropped: that coin's chain goes on from the last coin before it; the lost moves and lines go out again
  const c = pool.chainOf(e.txid);
  if (!c) return;
  const lost = c.dropped(e.txid);
  // a refusal (not node-down) will not change by sending the same thing again (a resend loop once sent one line ~8 times a
  // second for minutes): refused chat lines fail, refused batches go out again only with a growing wait, then stop
  const refused = refusedTx.delete(e.txid);
  if (refused) refusalStreak++;
  const giveUp = refused && refusalStreak > MAX_REFUSALS;
  if (lost.some((p) => p.meta.kind === 'funding')) {
    forget();
    env?.toast('Your deposit did not go through. Your wallet was not charged · Deposit again', 'bad');
    return;
  }
  const lostBatches = lost.filter((p) => p.meta.kind === 'batch');
  if (batcher && lostBatches.length && !giveUp) batcher.requeue(lostBatches.map((p) => (p.meta as { batch: Batch }).batch));
  const was = lost.filter((p) => counted.delete(p.txid));
  const r = useChain.getState().race;
  const wasB = was.filter((p) => p.meta.kind === 'batch' && r && p.meta.race === r.id);
  if (r && wasB.length) {
    useChain.setState({ race: { ...r, tx: r.tx - wasB.length, moves: r.moves - wasB.reduce((a, p) => a + (p.meta as { batch: Batch }).batch.moves.length, 0), fee: r.fee - wasB.reduce((a, p) => a + p.fee, 0n) } });
  }
  const dots = { ...useChain.getState().dots };
  // refused: those records never reach a block, so nothing went to miners (the notes under the lobby's hint say so)
  if (refused) for (const p of lost) if (p.meta.kind === 'emote') settleEmoteNote(p.meta.room, p.meta.list, { state: 'failed' });
  for (const p of lost) {
    if (p.meta.kind !== 'chat') continue;
    if (refused) { dots[p.meta.line] = { state: 'failed' }; settleChatNote(p.meta.line, { state: 'failed' }); }
    else chatQueue.unshift({ line: p.meta.line, build: p.meta.build, seq: p.meta.seq });
  }
  if (refused) useChain.setState({ dots });
  // lost emotes go out again (merged) unless Kaspa or the server refused them: those stay unrecorded
  if (!refused) {
    const again = lost.flatMap((p) => (p.meta.kind === 'emote' ? p.meta.list : []));
    if (again.length) emoteQueue.unshift(...again);
  }
  const t = useChain.getState().totals;
  useChain.setState({ totals: { ...t, fees: t.fees - was.reduce((a, p) => a + p.fee, 0n) } });
  showDeposit();
  if (giveUp) {
    if (refusalStreak === MAX_REFUSALS + 1) env?.toast('Kaspa refused this deposit\'s records · Withdraw and deposit again', 'bad', undefined, 9000);
    return;
  }
  kick(refused ? Math.min(250 * 2 ** refusalStreak, 8_000) : 250);
}

function delayedNow(): boolean {
  if (Date.now() < nodeDownUntil) return true;
  const oldest = pool?.oldest((p) => p.meta.kind !== 'funding');
  return !!oldest && Date.now() - oldest.sentAt > 4_000;
}

/** The server's own messages: the relay's answers and landings (through the backend), the ladder, the deposit. */
function onServerMsg(m: ServerMsg): void {
  backend?.serverMsg?.(m);
  if (m.t === 'chainCadence') {
    const r = useChain.getState().race;
    if (m.race === undefined || (r && r.id === m.race)) serverCadence = m.ms;
    kick();
  } else if (m.t === 'deposit' && m.deposit && record && m.deposit.address === record.address) {
    if (m.deposit.state === 'live') showDeposit('live');
    else if (m.deposit.state === 'refunded' || m.deposit.state === 'swept') forget();
    else if (m.deposit.state === 'failed') {
      // its payment was not seen in time: it may still arrive, so the key is kept aside and the server asked again
      if (env && record.fundingTxid) parkDeposit(record);
      forget();
      void findElsewhere();
    }
  } else if (m.t === 'deposit' && m.deposit && useChain.getState().elsewhere.some((o) => o.address === m.deposit!.address)) {
    // another browser's deposit moved (each of its records, a withdraw): updated here, no request
    const w = m.deposit;
    const open = w.state === 'live' || w.state === 'pending';
    useChain.setState({ elsewhere: useChain.getState().elsewhere.flatMap((o) => (o.address !== w.address ? [o] : open ? [{ ...o, value: BigInt(w.valueSompi) }] : [])) });
  } else if (m.t === 'sitOut') {
    const r = useChain.getState().race;
    if (r && r.id === m.race) { batcher = null; useChain.setState({ race: { ...r, off: true, offWhy: 'sit-out' } }); }
    else if (env && !useChain.getState().card) {
      // the race started without you (no deposit that can race, a public room's timer or the host's Start): you stay
      // in the lobby, and the deposit card asks for what the next one needs
      env.toast(m.reason === 'top-up' ? 'You sit this race out · top up to race' : m.reason === 'expired' ? 'You sit this race out · your deposit is a day old' : 'You sit this race out · deposit to race', 'info');
      if (!walletBlocked()) openCard(useChain.getState().deposit ? 'topup' : 'deposit', { kind: 'room' });
    }
  }
}

// ------------------------------------------------------------------ races: the batcher

let batcher: Batcher | null = null;
/** The server's step on the fallback ladder for this race (`RaceInfo.chain.cadenceMs`, then `chainCadence`). */
let serverCadence = 0;
/** The Seal Race lane records go in ('' = native; `RaceInfo.chain.lane`). */
let lane = '';
// dev server: the state, for the screenshot scripts
if (import.meta.env?.DEV && typeof window !== 'undefined') (window as unknown as { __raceChain?: unknown }).__raceChain = { setCadence: (ms: number) => { serverCadence = ms; }, state: useChain, debug: () => ({ batcher: !!batcher, backlog: batcher?.backlog, sent: batcher?.sentMoves, raceGo, pending: pool?.pending, coins: pool?.chains.map((c) => ({ slot: c.slot, pending: c.pending.length, value: String(c.head.value) })), route: backend?.kind }) };
let raceKey: Uint8Array = new Uint8Array(16);
let raceSeat = 0;
let raceGo = 0;
let timer: ReturnType<typeof setTimeout> | null = null;

const emptyRace = (id: number, off: boolean): RaceChain => ({ id, moves: 0, tx: 0, landed: 0, msSum: 0, lastMs: null, fee: 0n, lastTxid: null, landedFee: 0n, bestMs: null, paused: false, delayed: false, ended: false, off });

/** The server's `RaceInfo.chain` of the race on screen (kept for a deposit that arrives after the race loaded). */
let raceWire: RaceChainWire | undefined;

const gateNow = () => ({
  serverRoute: backend?.kind === 'server',
  chain: raceWire,
  // with the server's chain on, a race is recorded only when the server gave it a chain id and did not pause this seat
  depositReady: !!pool && !!record && canRace(pool.values()),
  otherTab: useChain.getState().otherTab,
});

function onRaceLoad(id: number, seat: number, room: string | null, chain?: RaceChainWire): void {
  const prev = useChain.getState().race;
  if (prev?.id === id && !prev.ended) return; // the same race after a reconnect
  raceWire = chain;
  raceGo = 0;
  const g = raceGate(gateNow());
  batcher = g.live ? new Batcher() : null;
  raceKey = chain ? fromHex(chain.raceId) : raceIdBytes(room ?? 'room', id);
  serverCadence = chain?.cadenceMs ?? 0;
  lane = chain?.lane ?? '';
  raceSeat = seat;
  useChain.setState({ race: g.live ? emptyRace(id, false) : { ...emptyRace(id, true), offWhy: g.why } });
}

function onRaceStart(id: number, goAt: number): void {
  if (useChain.getState().race?.id !== id) return;
  raceGo = goAt; // kept even when the race is off: a deposit picked up later starts recording from here
  if (!batcher) return;
  batcher.start(goAt);
  kick();
}

/** A race the game loaded before this module was listening (a reload mid-race): take it in, as the game had it. */
function catchUpRace(): void {
  const lr = liveRace();
  if (!lr || useChain.getState().race?.id === lr.id) return;
  onRaceLoad(lr.id, lr.you, useNet.getState().room?.code ?? null, lr.chain);
  if (lr.goAt !== null) onRaceStart(lr.id, lr.goAt);
}

/**
 * The deposit was picked up after the race loaded (a reload mid-race: the server's `raceLoad` comes ~300 ms after the
 * socket opens, the deposit after `/play/deposit` answers): record the rest of the race, from the next move on.
 */
function reviveRace(): void {
  const r = useChain.getState().race;
  if (!shouldRevive(r, gateNow())) return;
  batcher = new Batcher();
  if (raceGo > 0) batcher.start(raceGo);
  const { offWhy: _was, ...rest } = r!;
  useChain.setState({ race: { ...rest, off: false, joinedLate: true } });
  kick();
}

function onInputs(id: number, inputs: readonly WireInput[]): void {
  if (!batcher || useChain.getState().race?.id !== id) return;
  batcher.add(inputs.map(([seq, tick, action]) => ({ seq, tick, action })));
  if (batcher.everyMove) kick(); // every move goes out at once (outside the key handler: a timer, then idle time)
}

function onRaceEnd(id: number): void {
  const r = useChain.getState().race;
  if (!r || r.id !== id || r.ended) return;
  batcher?.finish();
  useChain.setState({ race: { ...r, ended: true } });
  if (!r.off) {
    const t = useChain.getState().totals;
    useChain.setState({ totals: { ...t, races: t.races + 1 } });
  }
  kick();
}

/** Poll soon (outside the frame loop: a timer, then idle time). */
function kick(delay = 0): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    const idle = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
    if (idle) idle(pump, { timeout: 200 });
    else pump();
  }, delay);
}

function pump(): void {
  // a wallet switched under the session: no record goes out (moves, chat, emotes wait; they go once it is back)
  if (walletBlocked()) { kick(1000); return; }
  const now = Date.now();
  const nodeUp = now >= nodeDownUntil;
  let r = useChain.getState().race;
  let more = false;
  if (batcher && pool && r && sk && record) {
    batcher.setCadence(serverCadence);
    batcher.maxPendingMoves = Math.max(2, pool.capacity);
    batcher.setWidened(windowFor(spendableOf(pool.values()), RECORD_FEE, raceMsLeft(now - raceGo), serverCadence));
    const batches = r.paused ? [] : batcher.poll(now, pool.pending, nodeUp);
    for (const b of batches) {
      const c = pool.pick(RECORD_FEE);
      if (!c) { batcher.requeue([b]); r = { ...r, paused: true }; break; }
      const txid = sendTx('batch', c, encodeBatch(raceKey, raceSeat, b.k, b.moves), { kind: 'batch', race: r.id, batch: b }, { race: r.id });
      if (!txid) break;
      const fee = c.pending.at(-1)!.fee;
      counted.add(txid);
      r = { ...r, tx: r.tx + 1, moves: r.moves + b.moves.length, fee: r.fee + fee, lastTxid: txid };
      const t = useChain.getState().totals;
      useChain.setState({ race: r, totals: { ...t, fees: t.fees + fee } });
    }
    if (!r.paused && batcher.backlog > 0 && !pool.values().some((v) => canRecord(v))) r = { ...r, paused: true };
    more = !batcher.drained && !r.paused;
    if (batcher.drained) batcher = null;
  }
  // chat lines waiting for a coin (rare: during the countdown, or after a drop)
  if (chatQueue.length && pool && nodeUp && pool.freeSlots > 0) sendChatQueue();
  if (chatQueue.length) more = true;
  // emotes waiting for a coin (a burst the coins could not keep up with): they go out merged
  if (emoteQueue.length && pool && nodeUp && pool.freeSlots > 0) sendEmoteQueue();
  if (emoteQueue.length) more = true;
  if (r) useChain.setState({ race: { ...r, delayed: delayedNow() } });
  if (pool?.pending) { showDeposit(); more = true; }
  if (more) kick(250);
}

// ------------------------------------------------------------------ chat records

const chatQueue: { line: number; build: ChatBuild; seq: number }[] = [];
const localSalts = new Map<string, Uint8Array>();
let chatRoom = 'room';

/** The room's salt: the server's (`RoomView.chainSalt`, members only), or one made here for the in-page fake. */
function saltOf(room: string): Uint8Array | null {
  if (backend?.kind === 'server') {
    const s = useNet.getState().room?.chainSalt;
    return s ? fromHex(s) : null;
  }
  let s = localSalts.get(room);
  if (!s) { s = randomBytes(16); localSalts.set(room, s); }
  return s;
}

function onChatLine(line: ChatLine, mine: boolean, room: string | null): void {
  if (line.sys) return;
  chatRoom = room ?? 'room';
  if (line.seq !== undefined) lineOfSeq.set(`${chatRoom}:${line.seq}`, line.id);
  if (lineOfSeq.size > 400) lineOfSeq.delete(lineOfSeq.keys().next().value!);
  // every player's line: a hollow dot while its transaction is on the way (the server stamps `chain`)
  if (!mine) {
    if (line.chain === 'pending') useChain.setState({ dots: { ...useChain.getState().dots, [line.id]: { state: 'pending' } } });
    return;
  }
  if (!pool || !record) return;
  if (backend?.kind === 'server' && (line.chain !== 'pending' || line.seq === undefined)) return; // the server does not expect a record for it
  const build: ChatBuild = line.e !== undefined ? { kind: 2, id: line.e } : line.q !== undefined ? { kind: 1, id: line.q } : { kind: 0, text: line.text };
  chatQueue.push({ line: line.id, build, seq: line.seq ?? line.id });
  noteOfLine.set(line.id, ownSendStarted('chat'));
  useChain.setState({ dots: { ...useChain.getState().dots, [line.id]: { state: 'pending' } } });
  if (pool.freeSlots > 0 && Date.now() >= nodeDownUntil) sendChatQueue();
  else kick(250);
}

/** The room's last lines (joining, or a reload): their dots as the server knows them; a pending one fills when it lands. */
function onChatHistory(lines: readonly ChatLine[], room: string | null): void {
  chatRoom = room ?? 'room';
  const dots = { ...useChain.getState().dots };
  let changed = false;
  for (const line of lines) {
    if (line.sys || line.seq === undefined) continue;
    lineOfSeq.set(`${chatRoom}:${line.seq}`, line.id);
    if (dots[line.id]) continue;
    if (line.chain === 'landed') { dots[line.id] = line.tx ? { state: 'landed', txid: line.tx } : { state: 'landed' }; changed = true; }
    else if (line.chain === 'pending') { dots[line.id] = { state: 'pending' }; changed = true; }
  }
  while (lineOfSeq.size > 400) lineOfSeq.delete(lineOfSeq.keys().next().value!);
  if (changed) useChain.setState({ dots });
}

function sendChatQueue(): void {
  while (chatQueue.length && pool && record && sk && pool.freeSlots > 0) {
    const q = chatQueue[0]!;
    const dots = { ...useChain.getState().dots };
    const c = pool.pick(RECORD_FEE);
    const salt = saltOf(chatRoom);
    if (!c || !salt) { chatQueue.shift(); dots[q.line] = { state: 'failed' }; useChain.setState({ dots }); settleChatNote(q.line, { state: 'failed' }); continue; }
    const payload = q.build.kind === 0 ? encodeChat(salt, q.seq, { kind: 0, address: record.owner, text: q.build.text }) : encodeChat(salt, q.seq, { kind: q.build.kind, id: q.build.id });
    chatQueue.shift();
    const txid = sendTx('chat', c, payload, { kind: 'chat', line: q.line, build: q.build, seq: q.seq }, { seq: q.seq });
    if (!txid) { kick(1_000); return; }
    dots[q.line] = { state: 'pending', txid };
    counted.add(txid);
    const t = useChain.getState().totals;
    useChain.setState({ dots, totals: { ...t, fees: t.fees + c.pending.at(-1)!.fee } });
  }
  showDeposit();
}

// ------------------------------------------------------------------ your notes under the lobby's hint (ownSends.ts)

/** Your chat line id → its note. */
const noteOfLine = new Map<number, number>();
/** Your emote (`room:seq`) → its note. */
const noteOfEmote = new Map<string, number>();
const trimNotes = (m: Map<unknown, number>) => { while (m.size > 200) m.delete(m.keys().next().value); };

function settleChatNote(line: number, patch: Parameters<typeof ownSendUpdate>[1]): void {
  const id = noteOfLine.get(line);
  if (id === undefined) return;
  noteOfLine.delete(line);
  ownSendUpdate(id, patch);
  trimNotes(noteOfLine);
}

/** The emotes going out in one record share one note ("2 emotes on Kaspa"): the others leave. */
function mergeEmoteNotes(room: string, list: readonly QueuedEmote[]): void {
  const ids = [...new Set(list.flatMap((q) => noteOfEmote.get(`${room}:${q.seq}`) ?? []))];
  const keep = ids[0];
  if (keep === undefined || ids.length < 2) return;
  ownSendDrop(ids.slice(1));
  for (const q of list) noteOfEmote.set(`${room}:${q.seq}`, keep);
  ownSendUpdate(keep, { n: list.length });
}

function settleEmoteNote(room: string, list: readonly QueuedEmote[], patch: Parameters<typeof ownSendUpdate>[1]): void {
  const ids = new Set(list.flatMap((q) => noteOfEmote.get(`${room}:${q.seq}`) ?? []));
  for (const q of list) noteOfEmote.delete(`${room}:${q.seq}`);
  for (const id of ids) ownSendUpdate(id, patch);
  trimNotes(noteOfEmote);
}

// ------------------------------------------------------------------ emote records

/** Your emotes waiting for a coin (most of the time empty: each goes out as it is relayed). */
const emoteQueue: QueuedEmote[] = [];
/** The in-page fake chain has no server to number the emotes: the tab counts them. */
let fakeEmoteSeq = 0;
const EMOTE_HINT_KEY = 'sealrace.kaspa.emoteHint';

/**
 * An emote the server relayed (anyone's; the emote already plays). Yours, with a deposit the server expects a record
 * from: it is queued and goes out at once when a coin has room. Without a deposit it stays unrecorded, and once per
 * browser the tab says how to put emotes on Kaspa. Never blocks and never gates the emote.
 */
function onEmote(_from: string, e: number, seq: number | undefined, pending: boolean, mine: boolean, room: string | null): void {
  const d = useChain.getState().deposit;
  const route = env ? backend?.kind ?? null : null;
  const action = emoteAction({
    mine, seq, pending, route,
    recordable: !!pool && !!record && !useChain.getState().otherTab && pool.values().some((v) => canRecord(v)),
    hasDeposit: !!d, sponsored: !!d?.sponsored,
  });
  if (action === 'hint-deposit' || action === 'hint-topup') { emoteHintOnce(action === 'hint-deposit' ? 'Deposit to put your emotes on Kaspa' : 'Top up to put your emotes on Kaspa'); return; }
  if (action !== 'record') return;
  const q: QueuedEmote = { seq: route === 'server' ? seq! : (fakeEmoteSeq = (fakeEmoteSeq + 1) & 0xffff), e, room: room ?? 'room' };
  emoteQueue.push(q);
  noteOfEmote.set(`${q.room}:${q.seq}`, ownSendStarted('emote'));
  if (pool && pool.freeSlots > 0 && Date.now() >= nodeDownUntil) sendEmoteQueue();
  else kick(250);
}

function emoteHintOnce(text: string): void {
  try {
    if (localStorage.getItem(EMOTE_HINT_KEY)) return;
    localStorage.setItem(EMOTE_HINT_KEY, '1');
  } catch { return; }
  env?.toast(text, 'info', undefined, 4_000);
}

/** Send what the queue holds while a coin has room: one record per emote, or the rest of a burst merged. */
function sendEmoteQueue(): void {
  while (emoteQueue.length && pool && record && sk && pool.freeSlots > 0) {
    const next = nextEmoteRecord(emoteQueue)!;
    const here = useNet.getState().room?.code ?? 'room';
    const salt = next.room === here || backend?.kind === 'fake' ? saltOf(next.room) : null;
    const c = pool.pick(RECORD_FEE);
    mergeEmoteNotes(next.room, next.list);
    // another room's emotes (you left it) or a deposit at its floor: they stay unrecorded (the emote already played)
    if (!salt || !c) { settleEmoteNote(next.room, next.list, { state: 'failed' }); continue; }
    const payload = emotesPayloadFor(salt, next.list.map((q) => ({ seq: q.seq, emote: q.e })));
    const txid = sendTx('emote', c, payload, { kind: 'emote', room: next.room, list: next.list }, {});
    if (!txid) { kick(1_000); return; }
    counted.add(txid);
    const t = useChain.getState().totals;
    useChain.setState({ totals: { ...t, fees: t.fees + c.pending.at(-1)!.fee } });
  }
  showDeposit();
}

// ------------------------------------------------------------------ the hooks the game calls

/** The game's hooks (ChainUi composes them with the wallet gate). */
export const hooks = {
  inputs: onInputs,
  raceLoad: onRaceLoad,
  raceStart: onRaceStart,
  raceEnd: onRaceEnd,
  chatLine: onChatLine,
  chatHistory: onChatHistory,
  emote: onEmote,
  serverMsg: onServerMsg,
  beforePlay(intent: PlayIntent): boolean {
    if (!env) return false;
    const s = useChain.getState();
    if (!s.owner) { env.signIn(); return true; }
    void checkExpiry();
    // the one rule (state.ts spendBlock): the same check as the emote keys and the chat box
    const block = spendBlockNow(intent.kind === 'chat' ? 'chat' : 'race');
    if (block === null) return false;
    if (block === 'wallet') return true; // the wallet-switch overlay is up and says what to do
    if (block === 'other-tab') { env.toast('You are racing in another tab. Close it to race here.', 'info'); return true; }
    openCard(block === 'top-up' ? 'topup' : 'deposit', intent);
    return true;
  },
  chatAllowed(): boolean {
    return spendBlockNow('chat') === null;
  },
};

/** The deposit's "about N races left" (its coins above their floors). */
export const racesLeftOf = (d: DepositView | null): number => (d ? racesLeft(d.values) : 0);
