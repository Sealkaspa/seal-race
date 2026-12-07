/**
 * Race on Kaspa's state, light enough for the game's first bundle (the HUD chip, the results line, the chat dots and
 * the lobby strip read it): zustand and types only. `store.ts` (loaded with the switch on) fills it.
 */
import { create } from 'zustand';
import type { PlayIntent } from './hooks.ts';
import { canRace, canRecord } from './money.ts';
import { useWalletWatch } from '../identity/walletWatch.ts';
import { addSend, liveSends, patchSend } from './ownSends.ts';
import type { OwnSend, OwnSendKind } from './ownSends.ts';

export type DotState = 'pending' | 'landed' | 'failed';
export interface Dot { state: DotState; txid?: string; ms?: number; /** When this tab saw it land (Date.now()): the short "on Kaspa" tick beside it. */ at?: number }

export interface RaceChain {
  id: number;
  /** Moves put on chain so far (handed to the node). */
  moves: number;
  /** Records sent. */
  tx: number;
  /** Records Kaspa accepted. */
  landed: number;
  msSum: number;
  lastMs: number | null;
  fee: bigint;
  lastTxid: string | null;
  /** Fees of the records Kaspa accepted (what has gone to miners so far). */
  landedFee: bigint;
  /** The fastest landing of the race, ms. */
  bestMs: number | null;
  /** The deposit reached the floor: recording stopped, the race goes on. */
  paused: boolean;
  /** The node is slow or down: records wait in the tab. */
  delayed: boolean;
  ended: boolean;
  /** Not recorded (no deposit at the start, the server paused this seat, another tab): the rest of the race is off. */
  off: boolean;
  /** Why it is off. */
  offWhy?: 'no-deposit' | 'sit-out' | 'other-tab' | 'server';
  /** Recording started after the race did (a reload mid-race): the moves before it are not in this tab's count. */
  joinedLate?: boolean;
}

export interface DepositView {
  address: string;
  /** Every coin's value now, summed (after the records already sent). */
  value: bigint;
  /** Each open coin's value (a deposit is up to 3 coins at one address). */
  values: bigint[];
  /** Paid by the sponsor: one race, every way out goes back to the sponsor. */
  sponsored?: boolean;
  /** 'pending' until the deposit transaction is accepted. */
  state: 'pending' | 'live';
  expiryDaa: number;
  fundingTxid: string;
}

export interface OtherDepositView {
  address: string;
  value: bigint;
  /** About when it comes back to the wallet by itself (Date.now() ms). */
  returnsAt: number;
  /** This browser holds its key (kept aside): Withdraw works without the wallet. */
  held: boolean;
}

export interface CardState {
  mode: 'deposit' | 'topup';
  then: PlayIntent | null;
}

export interface ChainState {
  network: string;
  /** The explorer's transaction link base (`/play/config` explorerTx). */
  explorerTx: string;
  owner: string | null;
  deposit: DepositView | null;
  card: CardState | null;
  step: string | null;
  problem: string | null;
  race: RaceChain | null;
  /** This session (this tab): races on Kaspa, emotes that landed on Kaspa, and every record's fee to miners. */
  totals: { races: number; fees: bigint; emotes: number };
  dots: Record<number, Dot>;
  /**
   * This player's other open deposits (another browser or device, or kept aside in this one): never in the way of a
   * new deposit here; each comes back to the wallet by itself at `returnsAt` (its 24 h expiry), and `held` ones (this
   * browser has the key) can be withdrawn at once.
   */
  elsewhere: OtherDepositView[];
  /** Another tab holds this address's deposit. */
  otherTab: boolean;
  /** The server offers this address its first race. */
  sponsorOffer: boolean;
  /** Where the transactions go: the game server's node, or the in-page fake chain (client-only dev). */
  route: 'server' | 'fake' | null;
  /**
   * The connected wallet's coins (UTXO values) as the game's node saw them when the card opened: the card shows which
   * amounts the wallet can build a payment for (KIP-9 storage mass, `walletSendFit`). null: unknown, nothing checked.
   */
  walletCoins: bigint[] | null;
}

export const useChain = create<ChainState>(() => ({
  network: '', explorerTx: '', owner: null, deposit: null, card: null, step: null, problem: null, race: null,
  totals: { races: 0, fees: 0n, emotes: 0 }, dots: {}, elsewhere: [], otherTab: false, sponsorOffer: false, route: null, walletCoins: null,
}));

// ------------------------------------------------------------------ emotes on Kaspa: the "on Kaspa" tick

/** A player's emote record that just landed (by player id): the small teal tick on their emote. */
export interface EmoteTick { at: number; ms: number; txid: string; n: number }
export const useEmoteTicks = create<Record<string, EmoteTick>>(() => ({}));
/** How long the tick shows (about one emote). */
export const EMOTE_TICK_MS = 2_400;

export function markEmoteLanded(from: string, txid: string, ms: number, n: number): void {
  useEmoteTicks.setState({ [from]: { at: Date.now(), ms, txid, n } });
}

// ------------------------------------------------------------------ landings, for the HUD's Kaspa moments

/**
 * One of the player's own records Kaspa accepted (a move record of the race on screen, a chat line, an emote record).
 * The HUD's moment line counts only moves (moments.ts): chat lines show their dot, emotes their tick.
 */
export interface LandingEvent { kind: 'move' | 'chat' | 'emote'; ms: number; fee: bigint; moves: number; txid: string }

const landingSubs = new Set<(e: LandingEvent) => void>();
/** Listen to the player's landings (no React state: the HUD draws them through refs). */
export function onLanding(cb: (e: LandingEvent) => void): () => void {
  landingSubs.add(cb);
  return () => { landingSubs.delete(cb); };
}
export function emitLanding(e: LandingEvent): void {
  for (const cb of landingSubs) cb(e);
}

// ------------------------------------------------------------------ your own emotes and chat lines: what went to miners

/** The notes under the lobby's hint (ownSends.ts): your emote and chat records, sending, landed with their fee, or not sent. */
export const useOwnSends = create<{ list: OwnSend[] }>(() => ({ list: [] }));
let ownSendId = 0;

/** A record of yours is on its way: a "Sending…" note; returns its id. */
export function ownSendStarted(kind: OwnSendKind, n = 1): number {
  const id = ++ownSendId;
  const now = Date.now();
  useOwnSends.setState({ list: addSend(liveSends(useOwnSends.getState().list, now), { id, kind, n, state: 'sending', at: now }) });
  return id;
}

export function ownSendUpdate(id: number, patch: Partial<Omit<OwnSend, 'id' | 'at'>>): void {
  useOwnSends.setState({ list: patchSend(useOwnSends.getState().list, id, { ...patch, at: Date.now() }) });
}

/** A press that sent nothing (no deposit that can pay, the wallet switched): one note, renewed on each press. */
export function ownSendBlocked(kind: OwnSendKind, block: SpendBlock): void {
  const now = Date.now();
  const rest = liveSends(useOwnSends.getState().list, now).filter((s) => s.state !== 'blocked');
  useOwnSends.setState({ list: addSend(rest, { id: ++ownSendId, kind, n: 1, state: 'blocked', block, at: now }) });
}

/** Notes merged into another one's record (a burst of emotes that went out together) leave. */
export function ownSendDrop(ids: readonly number[]): void {
  if (ids.length) useOwnSends.setState({ list: useOwnSends.getState().list.filter((s) => !ids.includes(s.id)) });
}

/** Can this deposit race now? */
export const depositCanRace = (d: DepositView | null): boolean => !!d && canRace(d.values);

/** What a recorded action pays: a race (the race gate) or one record (an emote's or a chat line's). */
export type SpendWhat = 'race' | 'emote' | 'chat';
/** Why it cannot go now: the wallet switched, another tab holds the deposit, no deposit, or one too low to pay. */
export type SpendBlock = 'wallet' | 'other-tab' | 'no-deposit' | 'top-up';

/**
 * ONE rule for every recorded action (a race start, an emote, a chat line), so Play again, Quick Race, the emote keys
 * and the chat box always agree: null = it may go (and it is paid from the deposit), else why not. `walletOff`: the
 * wallet is on another account or network than the session (identity/walletWatch.ts).
 */
export function spendBlock(s: Pick<ChainState, 'deposit' | 'otherTab'>, what: SpendWhat, walletOff = false): SpendBlock | null {
  if (walletOff) return 'wallet';
  if (s.otherTab) return 'other-tab';
  const d = s.deposit;
  if (!d) return 'no-deposit';
  const ok = what === 'race' ? canRace(d.values) : d.values.some((v) => canRecord(v));
  return ok ? null : 'top-up';
}

/** `spendBlock` with the live state. */
export const spendBlockNow = (what: SpendWhat): SpendBlock | null => spendBlock(useChain.getState(), what, useWalletWatch.getState().mismatch !== null);

/** The words of a blocked action (the note under the lobby hint, the buttons). */
export function spendBlockText(b: SpendBlock, what: SpendWhat): string {
  if (b === 'wallet') return 'Your wallet switched · switch it back first';
  if (b === 'other-tab') return 'Your deposit is in use in another tab';
  const verb = what === 'race' ? 'race' : what === 'emote' ? 'send emotes' : 'chat';
  return b === 'top-up' ? `Top up to ${verb}` : `Deposit to ${verb}`;
}

// ------------------------------------------------------------------ the player's choice: Kaspa pop-ups full or quiet

/** 'full': the moment line beside the chip; 'quiet': the chip and its counters only. */
export type PopsPref = 'full' | 'quiet';
const POPS_KEY = 'sealrace.kaspaPops';

function readPops(): PopsPref {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(POPS_KEY) === 'quiet' ? 'quiet' : 'full'; } catch { return 'full'; }
}

export const useKaspaPrefs = create<{ pops: PopsPref }>(() => ({ pops: readPops() }));

export function setKaspaPops(pops: PopsPref): void {
  try { localStorage.setItem(POPS_KEY, pops); } catch { /* private mode: this tab only */ }
  useKaspaPrefs.setState({ pops });
}
