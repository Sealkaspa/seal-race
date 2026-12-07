/**
 * The tab's session key and its deposit: a fresh random key per
 * deposit, kept in localStorage per network and player address, so a reload or a visit later the same day resumes the
 * same deposit. The key can only spend the deposit's coin through the contract: capped fees to miners, or everything
 * back to the player's own address. One tab holds the deposit at a time (a lock with a heartbeat).
 */
import type { DepositParams } from './codec.ts';

export interface DepositRecord extends DepositParams {
  network: string;
  /** The player's address (the deposit's owner). */
  owner: string;
  /** The session secret key (hex). */
  sessionSk: string;
  /** The deposit's P2SH address. */
  address: string;
  fundingTxid: string;
  /** What was deposited (sompi, decimal string). */
  amount: string;
  createdMs: number;
  /** The deposit's coins: the funding outputs (`txid:index`), followed by outpoint. */
  coins?: string[];
  /** Where it lives: the in-page fake chain or the game server's node. */
  backend?: 'fake' | 'server';
  /** Sponsored (owner = the sponsor's key, `ownerPk`). */
  sponsored?: boolean;
  /**
   * Saved BEFORE the wallet opens (a payment whose key was lost could never be withdrawn or refunded):
   * 'paying' = the wallet may or may not have paid (`fundingTxid` empty); 'unregistered' = paid (`fundingTxid` set)
   * but the game server has not recorded it yet. Absent = a normal deposit.
   */
  phase?: 'paying' | 'unregistered';
}

const keyOf = (network: string, owner: string): string => `sealrace.deposit.${network}.${owner}`;

export function loadDeposit(network: string, owner: string): DepositRecord | null {
  try {
    const raw = localStorage.getItem(keyOf(network, owner));
    if (!raw) return null;
    const r = JSON.parse(raw) as DepositRecord;
    return typeof r.sessionSk === 'string' && typeof r.address === 'string' && r.owner === owner ? r : null;
  } catch {
    return null;
  }
}

export function saveDeposit(r: DepositRecord): void {
  try { localStorage.setItem(keyOf(r.network, r.owner), JSON.stringify(r)); } catch { /* private mode: this tab only */ }
}

export function clearDeposit(network: string, owner: string): void {
  try { localStorage.removeItem(keyOf(network, owner)); } catch { /* fine */ }
}

// ------------------------------------------------------------------ deposits kept aside (never a lost key)

/**
 * Deposits this browser holds the key for but does not play with: one whose registration is still being retried when
 * the player deposits again, or one set aside by a newer deposit. Kept per network and player until the server says
 * it is closed, or until its keyless refund has surely returned it (`recover.ts`). Their keys can still Withdraw them.
 */
const parkedKey = (network: string, owner: string): string => `sealrace.deposit.parked.${network}.${owner}`;

export function loadParked(network: string, owner: string): DepositRecord[] {
  try {
    const raw = localStorage.getItem(parkedKey(network, owner));
    const list = raw ? (JSON.parse(raw) as DepositRecord[]) : [];
    return Array.isArray(list) ? list.filter((r) => r && typeof r.sessionSk === 'string' && typeof r.address === 'string' && r.owner === owner) : [];
  } catch {
    return [];
  }
}

function saveParked(network: string, owner: string, list: readonly DepositRecord[]): void {
  try {
    if (list.length === 0) localStorage.removeItem(parkedKey(network, owner));
    else localStorage.setItem(parkedKey(network, owner), JSON.stringify(list));
  } catch { /* private mode: this tab only */ }
}

/** Keep a deposit's record aside (replacing an older copy of the same deposit). */
export function parkDeposit(r: DepositRecord): void {
  saveParked(r.network, r.owner, [...loadParked(r.network, r.owner).filter((x) => x.address !== r.address), r]);
}

export function dropParked(network: string, owner: string, address: string): void {
  saveParked(network, owner, loadParked(network, owner).filter((x) => x.address !== address));
}

// ------------------------------------------------------------------ one tab holds the deposit

const TAB_ID = Math.random().toString(36).slice(2);
const LOCK_FRESH_MS = 6_000;
const lockKey = (owner: string): string => `sealrace.deposit.lock.${owner}`;
let beat: ReturnType<typeof setInterval> | null = null;

/** Hold the deposit in this tab; false when another tab holds it (its heartbeat is fresh). */
export function claimTab(owner: string): boolean {
  try {
    const raw = localStorage.getItem(lockKey(owner));
    const l = raw ? (JSON.parse(raw) as { tab: string; at: number }) : null;
    if (l && l.tab !== TAB_ID && Date.now() - l.at < LOCK_FRESH_MS) return false;
    const write = () => localStorage.setItem(lockKey(owner), JSON.stringify({ tab: TAB_ID, at: Date.now() }));
    write();
    if (beat) clearInterval(beat);
    beat = setInterval(() => { try { write(); } catch { /* fine */ } }, 2_000);
    addEventListener('pagehide', () => releaseTab(owner), { once: true });
    return true;
  } catch {
    return true;
  }
}

export function releaseTab(owner: string): void {
  if (beat) clearInterval(beat);
  beat = null;
  try {
    const raw = localStorage.getItem(lockKey(owner));
    if (raw && (JSON.parse(raw) as { tab: string }).tab === TAB_ID) localStorage.removeItem(lockKey(owner));
  } catch { /* fine */ }
}

// ------------------------------------------------------------------ the session's totals (survive a reload of this tab)

const totalsKey = (network: string, owner: string): string => `sealrace.chain.totals.${network}.${owner}`;

export interface SessionTotals { races: number; fees: bigint; emotes: number }

export function loadTotals(network: string, owner: string): SessionTotals {
  try {
    const raw = sessionStorage.getItem(totalsKey(network, owner));
    if (raw) {
      const t = JSON.parse(raw) as { races: number; fees: string; emotes?: number };
      if (Number.isFinite(t.races) && /^-?\d+$/.test(t.fees)) return { races: t.races, fees: BigInt(t.fees), emotes: Number.isFinite(t.emotes) ? t.emotes! : 0 };
    }
  } catch { /* fine */ }
  return { races: 0, fees: 0n, emotes: 0 };
}

export function saveTotals(network: string, owner: string, t: SessionTotals): void {
  try { sessionStorage.setItem(totalsKey(network, owner), JSON.stringify({ races: t.races, fees: t.fees.toString(), emotes: t.emotes })); } catch { /* fine */ }
}
