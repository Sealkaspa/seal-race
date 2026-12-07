/**
 * Shop payments this browser made and has not seen settled: saved the moment the wallet returns the txid, so a closed
 * tab, a reload or a slow Kaspa API never loses a purchase. The Shop asks the server about each again on every visit
 * and keeps asking while the tab is open; the server keeps the claim too and settles it by itself (service.ts
 * retryClaims). Per network and address. Pure apart from localStorage, so the rules are tested on their own.
 */

export interface PendingBuy {
  itemId: string;
  name: string;
  txid: string;
  /** When the wallet returned the txid. */
  at: number;
}

/** A pending buy is asked about for this long; the server keeps its own copy beyond it. */
export const PENDING_BUY_KEEP_MS = 7 * 24 * 3_600_000;

const keyOf = (network: string, address: string): string => `sealrace.shop.pending.${network}.${address}`;

export function loadPendingBuys(network: string, address: string, now = Date.now()): PendingBuy[] {
  try {
    const raw = localStorage.getItem(keyOf(network, address));
    if (!raw) return [];
    const list = JSON.parse(raw) as PendingBuy[];
    if (!Array.isArray(list)) return [];
    return list.filter((b) => typeof b?.txid === 'string' && /^[0-9a-f]{64}$/.test(b.txid) && typeof b.itemId === 'string' && now - Number(b.at) < PENDING_BUY_KEEP_MS);
  } catch {
    return [];
  }
}

function store(network: string, address: string, list: PendingBuy[]): void {
  try {
    if (list.length === 0) localStorage.removeItem(keyOf(network, address));
    else localStorage.setItem(keyOf(network, address), JSON.stringify(list));
  } catch { /* private mode: this tab only (the server keeps its own copy) */ }
}

/** Save (or refresh) one; one entry per txid. */
export function savePendingBuy(network: string, address: string, b: PendingBuy): void {
  store(network, address, [...loadPendingBuys(network, address, b.at).filter((x) => x.txid !== b.txid), b]);
}

export function dropPendingBuy(network: string, address: string, txid: string): void {
  store(network, address, loadPendingBuys(network, address).filter((x) => x.txid !== txid));
}

/** The wait before the claim's next try: quick at first, then every 30 s, while the tab is open (never gives up). */
export function claimDelayMs(attempt: number): number {
  if (attempt < 10) return 1_500;
  if (attempt < 40) return 4_000;
  return 30_000;
}

/** What a claim answer means for the saved entry: keep asking, or drop it (owned, or refused for good). */
export function claimOutcome(r: { status: 'owned' | 'pending' } | { error: { status: number } }): 'owned' | 'retry' | 'refused' {
  if ('status' in r) return r.status === 'owned' ? 'owned' : 'retry';
  const s = r.error.status;
  // offline (0), the server or the Kaspa API down (5xx), rate-limited, or a session to renew: try again later
  if (s === 0 || s >= 500 || s === 429 || s === 401) return 'retry';
  return 'refused';
}
