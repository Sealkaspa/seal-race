/**
 * What the tab does with a deposit record it holds the key for (the saved one, or one kept aside), from what the game
 * server says about that deposit. Pure, so the rules are tested on their own:
 *
 * - 'register': paid, but the server has not recorded it (the answer was lost, the server was down, or it marked it
 *   failed because the payment was late). Registering is idempotent per payment on the server, so this is always safe
 *   and is tried on every visit and every half minute while the tab is open.
 * - 'adopt': open on the server: race with it (or Withdraw it).
 * - 'find': the wallet may have paid but gave no txid: ask the server to look at the deposit's address (it records
 *   what it finds). Never forgotten while it may matter: a deposit's key is the only way to rebuild its address.
 * - 'wait': not settled yet (the wallet may still be paying, a withdraw is landing): keep the key, look again later.
 * - 'drop': closed on the server, or old enough that its keyless refund has surely returned it (the key is no longer
 *   needed for anything): forget the key.
 */
import type { DepositStateName } from '@kasseal/seal-race-net';
import type { DepositRecord } from './session.ts';

export type RecoverAction = 'register' | 'find' | 'adopt' | 'wait' | 'drop';

/** A record whose server state is unknown or failed is kept this long: past its 24 h expiry and the sweep's grace. */
export const KEEP_KEY_MS = 48 * 3_600_000;
/**
 * A 'paying' record (the wallet never gave us a txid) is looked for at its address ('find') from this long after it was
 * made (the wallet window may still be open before that), until KEEP_KEY_MS: a payment the wallet did make is found and
 * recorded by the server, so it races, can be withdrawn, and is refunded by the sweep after 24 h like any deposit.
 */
export const FIND_AFTER_MS = 2 * 60_000;

export function recoverAction(r: DepositRecord, server: DepositStateName | null, now: number): RecoverAction {
  if (r.phase === 'paying' || !r.fundingTxid) {
    if (server === 'refunded' || server === 'swept') return 'drop';
    if (server === 'pending' || server === 'live') return 'adopt'; // found earlier (by this tab or another)
    if (now - r.createdMs > KEEP_KEY_MS) return 'drop';
    return now - r.createdMs < FIND_AFTER_MS ? 'wait' : 'find';
  }
  if (server === 'refunded' || server === 'swept') return 'drop';
  if (server === 'closing') return 'wait';
  if (r.phase === 'unregistered') return 'register';
  if (server === 'pending' || server === 'live') return 'adopt';
  // failed (its payment was not seen in time) or unknown to the server: register again while the key may matter
  return now - r.createdMs > KEEP_KEY_MS ? 'drop' : 'register';
}

/** About when an open deposit comes back to the wallet by itself (its expiry), from the node's DAA score now. */
/**
 * After a deposit payment failed: true only when the wallet clearly said nothing was sent (the player closed it, no
 * wallet, the wrong network or account, or the wallet's own "nothing was sent"). Anything else (an error after the
 * wallet may have broadcast, an answer without a txid) keeps the key: the payment may be at the deposit's address.
 */
export function walletSentNothing(err: unknown): boolean {
  const e = err as { kind?: unknown; message?: unknown } | null;
  if (e && (e.kind === 'rejected' || e.kind === 'missing' || e.kind === 'network' || e.kind === 'account')) return true;
  return typeof e?.message === 'string' && /Nothing was sent\./.test(e.message);
}

export function returnsInMs(expiryDaa: bigint, daaNow: bigint): number {
  return expiryDaa > daaNow ? Number(expiryDaa - daaNow) * 100 : 0;
}

/** "in about 16 h", "in about 40 min", "soon". */
export function fmtReturnsIn(ms: number): string {
  if (ms <= 5 * 60_000) return 'soon';
  if (ms < 90 * 60_000) return `in about ${Math.round(ms / 60_000)} min`;
  return `in about ${Math.round(ms / 3_600_000)} h`;
}
