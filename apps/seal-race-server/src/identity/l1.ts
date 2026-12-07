/**
 * Read-only transaction lookups on Kaspa L1, and the shop's payment check.
 *
 * The source is the public Kaspa REST API (api.kaspa.org / api-tn10.kaspa.org), shape checked against
 * `GET /transactions/{txid}?inputs=true&outputs=true&resolve_previous_outpoints=light` (`is_accepted`,
 * `accepting_block_blue_score`, `accepting_block_time`, inputs' `previous_outpoint_address` / `_amount`, outputs'
 * `amount` / `script_public_key_address`; 404 for an unknown txid) and `GET /info/virtual-chain-blue-score`
 * (`{ blueScore }`). Nothing here signs, sends or holds anything.
 */
import { CONFIRM_DEPTH } from '@kasseal/seal-race-net';

export interface L1Tx {
  txid: string;
  accepted: boolean;
  acceptingBlueScore: number | null;
  acceptingTimeMs: number | null;
  inputs: { address: string | null; amount: bigint }[];
  /** `index`: the output's index when the API names it (else its place in the list). */
  outputs: { address: string | null; amount: bigint; index?: number }[];
}

export interface TxSource {
  /** The transaction, or null when the API does not know it (yet). */
  tx(txid: string): Promise<L1Tx | null>;
  virtualBlueScore(): Promise<number>;
}

const TIMEOUT_MS = 8_000;

export class KaspaRestSource implements TxSource {
  readonly #base: string;
  readonly #fetch: typeof fetch;
  constructor(base: string, f: typeof fetch = fetch) {
    this.#base = base;
    this.#fetch = f;
  }

  async #get(path: string): Promise<unknown | null> {
    const r = await this.#fetch(`${this.#base}${path}`, { signal: AbortSignal.timeout(TIMEOUT_MS), headers: { accept: 'application/json' } });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`kaspa api ${r.status}`);
    return r.json();
  }

  async tx(txid: string): Promise<L1Tx | null> {
    const j = (await this.#get(`/transactions/${txid}?inputs=true&outputs=true&resolve_previous_outpoints=light`)) as Record<string, unknown> | null;
    if (j === null) return null;
    const ins = Array.isArray(j['inputs']) ? (j['inputs'] as Record<string, unknown>[]) : [];
    const outs = Array.isArray(j['outputs']) ? (j['outputs'] as Record<string, unknown>[]) : [];
    const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return {
      txid: String(j['transaction_id'] ?? txid),
      accepted: j['is_accepted'] === true,
      acceptingBlueScore: n(j['accepting_block_blue_score']),
      acceptingTimeMs: n(j['accepting_block_time']),
      inputs: ins.map((i) => ({ address: typeof i['previous_outpoint_address'] === 'string' ? i['previous_outpoint_address'] : null, amount: BigInt(String(i['previous_outpoint_amount'] ?? 0)) })),
      outputs: outs.map((o, i) => ({ address: typeof o['script_public_key_address'] === 'string' ? o['script_public_key_address'] : null, amount: BigInt(String(o['amount'] ?? 0)), index: n(o['index']) ?? i })),
    };
  }

  async virtualBlueScore(): Promise<number> {
    const j = (await this.#get('/info/virtual-chain-blue-score')) as { blueScore?: unknown } | null;
    const v = Number(j?.blueScore);
    if (!Number.isFinite(v)) throw new Error('kaspa api: no blue score');
    return v;
  }
}

export interface TxDepth {
  found: boolean;
  accepted: boolean;
  confirmations: number;
}

export async function depthOf(src: TxSource, tx: L1Tx | null): Promise<TxDepth> {
  if (tx === null) return { found: false, accepted: false, confirmations: 0 };
  if (!tx.accepted || tx.acceptingBlueScore === null) return { found: true, accepted: false, confirmations: 0 };
  const v = await src.virtualBlueScore();
  return { found: true, accepted: true, confirmations: Math.max(0, v - tx.acceptingBlueScore) };
}

/** Why a shop payment is not (yet) good. */
export type PaymentVerdict =
  | { ok: true; paidSompi: bigint }
  | { ok: false; pending: true; reason: 'not-found' | 'unconfirmed'; confirmations: number }
  | { ok: false; pending: false; reason: 'wrong-sender' | 'wrong-receiver' | 'wrong-amount' | 'too-old' };

export interface PaymentRule {
  /** The signed-in address: every input must be its own. */
  sender: string;
  /** The company wallet. */
  receiver: string;
  priceSompi: bigint;
  now: number;
  maxAgeMs: number;
}

/**
 * The payment check: found, accepted and `CONFIRM_DEPTH` deep; every input spent from the signed-in address (so the
 * player paid it, not someone else's payment claimed by them); the outputs to the company wallet add up to at least
 * the price; accepted within `maxAgeMs`. Anti-replay (one txid = one purchase) is the store's unique txid.
 */
export function judgePayment(tx: L1Tx | null, depth: TxDepth, rule: PaymentRule): PaymentVerdict {
  if (tx === null || !depth.found) return { ok: false, pending: true, reason: 'not-found', confirmations: 0 };
  if (tx.inputs.length === 0 || tx.inputs.some((i) => i.address !== rule.sender)) return { ok: false, pending: false, reason: 'wrong-sender' };
  const paid = tx.outputs.filter((o) => o.address === rule.receiver).reduce((s, o) => s + o.amount, 0n);
  if (paid === 0n) return { ok: false, pending: false, reason: 'wrong-receiver' };
  if (paid < rule.priceSompi) return { ok: false, pending: false, reason: 'wrong-amount' };
  if (!depth.accepted || depth.confirmations < CONFIRM_DEPTH) return { ok: false, pending: true, reason: 'unconfirmed', confirmations: depth.confirmations };
  if (tx.acceptingTimeMs !== null && rule.now - tx.acceptingTimeMs > rule.maxAgeMs) return { ok: false, pending: false, reason: 'too-old' };
  return { ok: true, paidSompi: paid };
}

/** Each output's address by index (null where the API names none), or null for a transaction the API does not know. */
export function outputAddresses(tx: L1Tx | null): (string | null)[] | null {
  if (tx === null) return null;
  const out: (string | null)[] = [];
  tx.outputs.forEach((o, i) => {
    const at = o.index ?? i;
    if (Number.isInteger(at) && at >= 0 && at < 10_000) out[at] = o.address === null ? null : o.address.toLowerCase();
  });
  return Array.from(out, (a) => a ?? null);
}
