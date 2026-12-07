/**
 * The keyless refund sweep: a timer inside the game server that holds no key and no money.
 * Every `everyMs` it looks at the open deposits whose expiry passed more than `graceDaa` ago, and for each coin that
 * still exists builds the keyless `refundExpired` (no signature; the fee comes from the coin; the output can only be
 * the owner's P2PK) and relays it. Sponsored coins (2 h expiry) go back to the sponsor the same way.
 *
 * Deposits marked failed (their funding was not seen within the wait) in the last 3 days are looked at too: a payment
 * that arrived late is refunded the same way.
 *
 * If the server is down nothing is lost: the sweep runs when it is back, the player can use "Get it back now" with
 * their wallet, and anyone may submit the same refund.
 */
import { buildRefundExpired, DepositRefused } from '@kasseal/seal-race-net/chain';
import type { DepositRegistry } from './deposits.ts';
import type { ChainNode } from './node.ts';
import type { ChainRelay } from './relay.ts';

export interface SweepResult {
  checked: number;
  refunded: string[];
  closed: number;
  skipped: number;
}

export class RefundSweep {
  readonly #reg: DepositRegistry;
  readonly #node: ChainNode;
  readonly #relay: ChainRelay;
  readonly #graceDaa: bigint;
  #running = false;
  readonly totals = { refunds: 0, closed: 0, errors: 0 };

  constructor(reg: DepositRegistry, node: ChainNode, relay: ChainRelay, graceDaa: bigint) {
    this.#reg = reg;
    this.#node = node;
    this.#relay = relay;
    this.#graceDaa = graceDaa;
  }

  /** One pass. Never throws; a pass already running is skipped. */
  async run(): Promise<SweepResult> {
    const out: SweepResult = { checked: 0, refunded: [], closed: 0, skipped: 0 };
    if (this.#running || !this.#node.up) return out;
    this.#running = true;
    try {
      const daa = await this.#node.virtualDaa();
      for (const d of this.#reg.open()) {
        if (d.state.expiryDaa + this.#graceDaa > daa) continue;
        out.checked++;
        const utxos = (await this.#node.utxos([d.scriptAddress])).filter((u) => u.address === d.scriptAddress);
        const pending = await this.#node.pendingOutputs([d.scriptAddress]);
        if (pending.length > 0) {
          out.skipped++; // still moving (a late record, or someone's refund): next pass
          continue;
        }
        if (utxos.length === 0) {
          // nothing left at the address: it was withdrawn, reclaimed or refunded by someone else
          this.#reg.closed(d, 'refunded', d.closedTxid ?? '');
          out.closed++;
          this.totals.closed++;
          continue;
        }
        // every coin at the address, one keyless refund each (the deposit's own coins and anything else paid to it)
        let left = utxos.length;
        for (const u of utxos) {
          try {
            const b = buildRefundExpired({ coin: { outpoint: u.outpoint, value: u.amount, state: d.state }, virtualDaa: daa });
            const track = this.#reg.trackOf(d, u.outpoint);
            const err = this.#relay.enqueue({
              tx: b.tx, txid: b.txid, fee: b.fee, kind: 'sweep', room: null, spends: `${u.outpoint.txid}:${u.outpoint.index}`,
              onLanded: () => {
                left--;
                if (track) this.#reg.coinClosed(d, track, 'swept', b.txid);
                if (left === 0 && d.status !== 'swept') this.#reg.closed(d, 'swept', b.txid);
              },
            });
            if (err) out.skipped++;
            else {
              out.refunded.push(b.txid);
              this.totals.refunds++;
              this.#reg.closing(d, b.txid, track);
            }
          } catch (e) {
            if (!(e instanceof DepositRefused)) throw e;
            this.totals.errors++;
            out.skipped++; // e.g. a coin below the fee floor: nothing a keyless refund can do
          }
        }
      }
      // a deposit marked failed (its funding not seen within the wait) that was paid after all: its coins are refunded
      // the same keyless way, so a late payment is never left at its address
      for (const d of this.#reg.failedRecent()) {
        if (d.state.expiryDaa + this.#graceDaa > daa) continue;
        out.checked++;
        const utxos = (await this.#node.utxos([d.scriptAddress])).filter((u) => u.address === d.scriptAddress);
        if (utxos.length > 0) this.#node.watch([d.scriptAddress]); // the landing is seen through the address (closed() unwatches it)
        let left = utxos.length;
        for (const u of utxos) {
          try {
            const b = buildRefundExpired({ coin: { outpoint: u.outpoint, value: u.amount, state: d.state }, virtualDaa: daa });
            const err = this.#relay.enqueue({
              tx: b.tx, txid: b.txid, fee: b.fee, kind: 'sweep', room: null, spends: `${u.outpoint.txid}:${u.outpoint.index}`,
              onLanded: () => {
                if (--left === 0) this.#reg.closed(d, 'swept', b.txid);
              },
            });
            if (err) out.skipped++;
            else {
              out.refunded.push(b.txid);
              this.totals.refunds++;
            }
          } catch (e) {
            if (!(e instanceof DepositRefused)) throw e;
            this.totals.errors++;
            out.skipped++;
          }
        }
      }
    } catch {
      this.totals.errors++;
    } finally {
      this.#running = false;
    }
    return out;
  }
}
