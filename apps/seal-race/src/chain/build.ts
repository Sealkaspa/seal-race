/**
 * The RaceDeposit transactions the tab builds, from the shared chain library
 * (`@kasseal/seal-race-net/chain`): byte for byte what the game server's relay checks (`checkDepositSpend`) and the shared
 * vectors pin. `record` and `withdraw` are signed here with the session key (SIGHASH_ALL, the 65-byte slot); the
 * keyless `refundExpired` needs no signature; `reclaim` and the deposit's funding are signed by the owner's wallet
 * (the fake wallet's test key in local development, `signWallet`).
 */
import {
  buildDepositFunding, buildReclaim, buildRecord, buildRefundExpired, buildWithdraw, p2pkScriptOf, signInput, txidOf, verifyInput, xOnlyPublicKey,
} from '@kasseal/seal-race-net/chain';
import type { Built, ChainTx, DepositCoin, DepositState, P2pkUtxo } from '@kasseal/seal-race-net/chain';

export type { Built, ChainTx, DepositCoin, DepositState, P2pkUtxo };
export { txidOf };

/** A signed record (a move, a catch-up batch or a chat line) on `coin`; `next` is the coin it creates. */
export function recordTx(coin: DepositCoin, payload: Uint8Array, sessionSk: Uint8Array, lane?: string): { tx: ChainTx; txid: string; fee: bigint; next: DepositCoin } {
  const b = buildRecord({ coin, payload, ...(lane ? { lane } : {}) });
  return { tx: signInput(b.tx, 0, sessionSk, coin.state.sessionKey), txid: b.txid, fee: b.fee, next: b.next! };
}

/** Withdraw one coin: its value less the fee to the owner (session key, no wallet window). */
export function withdrawTx(coin: DepositCoin, sessionSk: Uint8Array): { tx: ChainTx; txid: string; fee: bigint; value: bigint } {
  const b = buildWithdraw({ coin });
  return { tx: signInput(b.tx, 0, sessionSk, coin.state.sessionKey), txid: b.txid, fee: b.fee, value: b.tx.outputs[0]!.value };
}

/** The keyless refund of one coin after expiry: anyone may submit it; it can only pay the owner. */
export function refundExpiredTx(coin: DepositCoin, virtualDaa: bigint): { tx: ChainTx; txid: string; fee: bigint } {
  const b = buildRefundExpired({ coin, virtualDaa });
  return { tx: b.tx, txid: b.txid, fee: b.fee };
}

/** "Get it back now" for one coin: the whole coin to the owner, the fee from the owner's own UTXO (unsigned). */
export function reclaimTx(coin: DepositCoin, ownerFunding: readonly P2pkUtxo[]): Built {
  return buildReclaim({ coin, ownerFunding });
}

/** The deposit's funding: `coins` RaceDeposit outputs at the deposit address plus change, from the wallet's UTXOs (unsigned). */
export function fundingTx(state: DepositState, value: bigint, coins: number, funding: readonly P2pkUtxo[], changeSpk: Uint8Array): Built {
  return buildDepositFunding({ state, value, coins, funding, changeSpk });
}

/** The fake wallet's test signing: every input it owns (P2PK of its key), SIGHASH_ALL. */
export function signWallet(tx: ChainTx, secret: Uint8Array, indexes?: readonly number[]): ChainTx {
  const pk = xOnlyPublicKey(secret);
  const own = p2pkScriptOf(pk);
  let out = tx;
  tx.inputs.forEach((i, k) => {
    const mine = i.spk.length === own.length && i.spk.every((b, j) => b === own[j]);
    if (mine && (!indexes || indexes.includes(k))) out = signInput(out, k, secret, pk);
  });
  return out;
}

export { verifyInput };
