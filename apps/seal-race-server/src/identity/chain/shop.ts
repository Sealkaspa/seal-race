/**
 * Shop claims by chain read and the Locker cache, behind
 * `SEAL_RACE_SHOP_CONTRACT`. The item no longer comes from the client: a purchase is a Shop covenant transaction
 * (`buy` or `open`) and the server only reads it.
 *
 * `POST /play/shop/claim { txid }` (claim):
 *   1. the transaction is accepted and CONFIRM_DEPTH (10) deep;
 *   2. input 0 carries the Shop lineage id S of this network; output 1 is a covenant cell (the Locker K);
 *   3. the payload is a `KG 01 09` receipt;
 *   4. output 2 pays the network's fund address at least the receipt's price (redundant with the contract);
 *   5. K's genesis was authorised by an S input (once per Locker, cached forever);
 *   6. output 1's script is the Locker of (S, the signed-in address's key, the receipt's owned flags): so a purchase
 *      made from one address can only be claimed by that address.
 * Then the Locker (its outpoint and owned flags) is stored and `owned` follows from it.
 *
 * `GET /play/me` (lockerOf): the latest Locker, cached 10 minutes; a miss follows the address's history for `KG 01 09`
 * receipts. `GET /play/shop/cell` (cells): the Shop's UTXOs that carry lineage S (plain dust sent to the address is
 * dropped), cached 1 s.
 *
 * Before any claim the Shop's own genesis is checked once (`verifyShopGenesis`): exactly
 * one output bound to S, S recomputed with KIP-20, the network's Shop build with the published catalogue
 * (`SEAL_RACE_SHOP_GENESIS_SPK`). Until it passes, claims answer 503 `shop-unverified`. Items are granted only from
 * Lockers whose genesis was authorised by an S input: a forged Locker may buy (it pays the fund in full) but
 * never counts here.
 *
 * Wallet fallback (design note only, not built, and not supported by Shop v1): a plain payment to a pay-in contract address keyed to the buyer and the item, then a keyless follow-up that
 * runs the Shop. Room left here: the follow-up would have the purchase layout (input 0 = S, output 1 = K, output 2 =
 * the fund, a `KG 01 09` receipt), so steps 1–6 would apply to its txid unchanged; the claim would add a
 * `pendingPayment` answer while the pay-in waits (found through `ShopChainSource.utxos` of the pay-in address), and the
 * server, holding no key and no money, could submit the keyless follow-up through the relay. It needs a new Shop
 * build (a new S) that a new Shop genesis would need.
 *
 * The REST source's covenant fields (`covenant_id` per input and output, the authorising input of a genesis) are not
 * yet confirmed on api.kaspa.org for testnet-10 covenants: `ShopChainSource` is the interface; tests use a fake.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CONFIRM_DEPTH, SHOP_BUNDLES, SHOP_ITEMS, SOMPI_PER_KAS } from '@kasseal/seal-race-net';
import type { LockerWire, ShopCellWire } from '@kasseal/seal-race-net';
import { BUNDLE_CODE_FLAG, PayloadError, bytesEqual, decodeShopReceipt, fromHex, lockerScript, p2pkScriptOf, toHex, verifyShopGenesis, xOnlyKeyOfAddress } from '@kasseal/seal-race-net/chain';
import type { GenesisTxView } from '@kasseal/seal-race-net/chain';
import type { DatabaseSync } from 'node:sqlite';
import type { ShopChainConfig } from './config.ts';
import type { KaspaTotals } from './totals.ts';

/** A transaction as the shop check reads it. */
export interface CovTx {
  txid: string;
  accepted: boolean;
  acceptingBlueScore: number | null;
  inputs: { covenantId: string | null }[];
  outputs: { covenantId: string | null; spk: string; amount: bigint }[];
  /** Hex. */
  payload: string;
}

export interface ShopChainSource {
  tx(txid: string): Promise<CovTx | null>;
  /** The genesis transaction of lineage `id` with its covenant bindings (the S check), or null when unknown. */
  genesisTx(id: string): Promise<GenesisTxView | null>;
  virtualBlueScore(): Promise<number>;
  /** The genesis of covenant lineage `id`: its txid and the covenant id of the input that authorised it. */
  covenantGenesis(id: string): Promise<{ txid: string; authorizingCovenantId: string | null } | null>;
  /** UTXOs of an address with the covenant id their creating output carries. */
  utxos(address: string): Promise<{ outpoint: string; amount: bigint; covenantId: string | null }[]>;
  /** Accepted transactions of an address, newest first (receipts and closes). */
  history(address: string): Promise<CovTx[]>;
}

/** The item slot of every shop item (codes fixed forever, never reused: 4.1). */
export const SHOP_SLOTS: Readonly<Record<string, number>> = Object.freeze({
  'test-gold-body': 1, 'galaxy-body': 2, 'beanie-head': 3, 'crown-head': 4, 'scarf-neck': 5, 'kaspa-chain-neck': 6,
  'fedora-head': 7, 'glasses-face': 8, 'jacket-body': 9, 'goggles-face': 10,
});
/** Bundle index → bundle id. */
export const SHOP_BUNDLE_INDEX: readonly string[] = ['sutton-package'];

/** The item ids a Locker's owned flags give. */
export function itemsOfOwned(owned: Uint8Array | readonly number[]): string[] {
  const ids: string[] = [];
  for (const [id, slot] of Object.entries(SHOP_SLOTS)) if (owned[slot] === 1 && SHOP_ITEMS.some((i) => i.id === id)) ids.push(id);
  return ids;
}

/** The Locker template from the Shop build (`packages/contracts/shop/v1/artifacts/manifest.json`). */
export class LockerTemplate {
  readonly #suffixHex: string;
  readonly version: bigint;
  constructor(suffixHex: string, version = 1n) {
    this.#suffixHex = suffixHex;
    this.version = version;
  }

  static fromManifest(path: string = fileURLToPath(new URL('../../../../../packages/contracts/shop/v1/artifacts/manifest.json', import.meta.url))): LockerTemplate {
    const m = JSON.parse(readFileSync(path, 'utf8')) as { locker: { suffix: { hex: string } }; constants: { shop: { LOCKER_VERSION: number } } };
    return new LockerTemplate(m.locker.suffix.hex, BigInt(m.constants.shop.LOCKER_VERSION));
  }

  /** The Locker's P2SH script for this state: `aa 20 blake2b(6b || 20 S || 20 owner || 20 owned || 08 version || suffix) 87`. */
  script(shopId: Uint8Array, ownerPk: Uint8Array, owned: Uint8Array): Uint8Array {
    return lockerScript({ shopId, ownerPk, owned, version: this.version }, this.#suffixHex);
  }
}

export class ShopClaimError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ShopClaimError';
    this.status = status;
    this.code = code;
  }
}

export type ChainClaim =
  | { status: 'owned'; items: string[]; locker: LockerWire; txid: string }
  | { status: 'pending'; reason: 'not-found' | 'unconfirmed'; confirmations: number };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS lockers (
  locker_id TEXT PRIMARY KEY, address TEXT NOT NULL, genesis_ok INTEGER NOT NULL DEFAULT 0, outpoint TEXT NOT NULL,
  owned TEXT NOT NULL, txid TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS lockers_address ON lockers (address);
`;

export class ShopChain {
  readonly #cfg: ShopChainConfig;
  readonly #src: ShopChainSource;
  readonly #template: LockerTemplate;
  readonly #db: DatabaseSync;
  readonly #clock: () => number;
  readonly #fundSpk: Uint8Array;
  readonly #totals: KaspaTotals | null;
  readonly #cache = new Map<string, { at: number; locker: LockerWire | null }>();
  #cells: { at: number; body: ShopCellWire } | null = null;
  /** The S genesis passed `verifyShopGenesis` (checked once). */
  #verified = false;
  /** Why it did not, for the logs. */
  genesisProblem: string | null = null;

  constructor(cfg: ShopChainConfig, src: ShopChainSource, template: LockerTemplate, db: DatabaseSync, clock: () => number = Date.now, totals: KaspaTotals | null = null) {
    this.#cfg = cfg;
    this.#src = src;
    this.#template = template;
    this.#db = db;
    this.#clock = clock;
    this.#fundSpk = p2pkScriptOf(xOnlyKeyOfAddress(cfg.fundAddress));
    this.#totals = totals;
    db.exec(SCHEMA);
  }

  /** Check the S genesis once. True when lineage S is the published Shop. */
  async verifyShop(): Promise<boolean> {
    if (this.#verified) return true;
    const g = await this.#src.genesisTx(this.#cfg.shopId);
    if (!g) {
      this.genesisProblem = 'the Shop genesis transaction was not found';
      return false;
    }
    const p = verifyShopGenesis(g, this.#cfg.shopId, fromHex(this.#cfg.genesisSpk));
    this.genesisProblem = p ?? null;
    this.#verified = p === undefined;
    return this.#verified;
  }

  /** The claim check (steps 1–6 above). */
  async claim(address: string, rawTxid: unknown): Promise<ChainClaim> {
    const txid = typeof rawTxid === 'string' ? rawTxid.toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(txid)) throw new ShopClaimError(400, 'bad-request', 'txid: 64 hex characters');
    if (!(await this.verifyShop())) throw new ShopClaimError(503, 'shop-unverified', `the Shop lineage is not verified: ${this.genesisProblem}`);
    const tx = await this.#src.tx(txid);
    if (!tx) return { status: 'pending', reason: 'not-found', confirmations: 0 };
    if (!tx.accepted || tx.acceptingBlueScore === null) return { status: 'pending', reason: 'unconfirmed', confirmations: 0 };
    const depth = Math.max(0, (await this.#src.virtualBlueScore()) - tx.acceptingBlueScore);
    if (depth < CONFIRM_DEPTH) return { status: 'pending', reason: 'unconfirmed', confirmations: depth };
    if (tx.inputs[0]?.covenantId !== this.#cfg.shopId) throw new ShopClaimError(422, 'not-a-purchase', 'input 0 is not the Shop');
    const lockerOut = tx.outputs[1];
    const k = lockerOut?.covenantId;
    if (!lockerOut || !k) throw new ShopClaimError(422, 'not-a-purchase', 'output 1 is not a Locker');
    let receipt;
    try {
      receipt = decodeShopReceipt(fromHex(tx.payload));
    } catch (e) {
      if (e instanceof PayloadError) throw new ShopClaimError(422, 'not-a-purchase', `no receipt: ${e.message}`);
      throw e;
    }
    const fund = tx.outputs[2];
    if (!fund || !bytesEqual(fromHex(fund.spk), this.#fundSpk) || fund.amount < BigInt(receipt.priceKas) * BigInt(SOMPI_PER_KAS)) {
      throw new ShopClaimError(422, 'wrong-receiver', 'output 2 does not pay the fund the price');
    }
    if (!(await this.#genesisOk(k))) throw new ShopClaimError(422, 'forged-locker', 'the Locker was not created by the Shop');
    let ownerPk: Uint8Array;
    try {
      ownerPk = xOnlyKeyOfAddress(address);
    } catch {
      throw new ShopClaimError(422, 'wrong-owner', 'the signed-in address is not a Schnorr P2PK address');
    }
    const expected = this.#template.script(fromHex(this.#cfg.shopId), ownerPk, receipt.newOwned);
    if (!bytesEqual(fromHex(lockerOut.spk), expected)) throw new ShopClaimError(422, 'wrong-owner', 'this purchase belongs to another address');
    const locker: LockerWire = { outpoint: `${txid}:1`, owned: Array.from(receipt.newOwned), id: k, valueSompi: lockerOut.amount.toString() };
    this.#db.prepare(`INSERT INTO lockers (locker_id, address, genesis_ok, outpoint, owned, txid, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?)
      ON CONFLICT(locker_id) DO UPDATE SET outpoint = excluded.outpoint, owned = excluded.owned, txid = excluded.txid, updated_at = excluded.updated_at`).run(
      k, address, locker.outpoint, toHex(receipt.newOwned), txid, this.#clock(),
    );
    this.#cache.set(address, { at: this.#clock(), locker });
    // the Raised for Kaspa Dollar tracker: what this confirmed purchase paid the fund (once per txid)
    this.#totals?.donation(txid, address, fund.amount);
    return { status: 'owned', items: itemsOfOwned(receipt.newOwned), locker, txid };
  }

  async #genesisOk(k: string): Promise<boolean> {
    const r = this.#db.prepare('SELECT genesis_ok FROM lockers WHERE locker_id = ?').get(k) as Record<string, unknown> | undefined;
    if (r && Number(r['genesis_ok']) === 1) return true;
    const g = await this.#src.covenantGenesis(k);
    return g !== null && g.authorizingCovenantId === this.#cfg.shopId;
  }

  /** The address's Locker: the cache (10 min), else SQLite, else the address's receipts on chain. */
  async lockerOf(address: string): Promise<LockerWire | null> {
    const c = this.#cache.get(address);
    if (c && this.#clock() - c.at < this.#cfg.lockerCacheMs) return c.locker;
    const row = this.#db.prepare('SELECT locker_id, outpoint, owned FROM lockers WHERE address = ? ORDER BY updated_at DESC LIMIT 1').get(address) as Record<string, unknown> | undefined;
    let locker: LockerWire | null = row ? { outpoint: String(row['outpoint']), owned: Array.from(fromHex(String(row['owned']))), id: String(row['locker_id']) } : null;
    if (!locker) {
      // a lost database or a new server: the newest receipt of this address that passes the claim check
      for (const t of await this.#src.history(address)) {
        if (!t.payload.startsWith('4b470109')) continue;
        try {
          const r = await this.claim(address, t.txid);
          if (r.status === 'owned') {
            locker = r.locker;
            break;
          }
        } catch {
          /* not this address's purchase */
        }
      }
    }
    this.#cache.set(address, { at: this.#clock(), locker });
    return locker;
  }

  /** The owned item ids known now, without a chain read (loadout checks on the race loop). */
  ownedCached(address: string): string[] {
    const c = this.#cache.get(address);
    if (c) return c.locker ? itemsOfOwned(c.locker.owned) : [];
    const row = this.#db.prepare('SELECT owned FROM lockers WHERE address = ? ORDER BY updated_at DESC LIMIT 1').get(address) as Record<string, unknown> | undefined;
    return row ? itemsOfOwned(fromHex(String(row['owned']))) : [];
  }

  /** The owned item ids of the address (from its Locker). */
  async owned(address: string): Promise<string[]> {
    const l = await this.lockerOf(address);
    return l ? itemsOfOwned(l.owned) : [];
  }

  /** `GET /play/shop/cell`: the live Shop cells (lineage S only), cached 1 s. */
  async cells(version: number): Promise<ShopCellWire> {
    const now = this.#clock();
    if (this.#cells && now - this.#cells.at < this.#cfg.cellCacheMs) return this.#cells.body;
    const utxos = await this.#src.utxos(this.#cfg.shopAddress);
    const body: ShopCellWire = {
      cells: utxos.filter((u) => u.covenantId === this.#cfg.shopId).map((u) => ({ outpoint: u.outpoint, valueSompi: u.amount.toString() })),
      version, shopId: this.#cfg.shopId,
      ...(this.#cfg.catalogueHex ? { catalogue: this.#cfg.catalogueHex, fundAddress: this.#cfg.fundAddress } : {}),
    };
    this.#cells = { at: now, body };
    return body;
  }
}

/** A bundle's receipt code (`0x8000 | index`) → bundle id, or undefined. */
export function bundleOfCode(code: number): string | undefined {
  return (code & BUNDLE_CODE_FLAG) !== 0 ? SHOP_BUNDLE_INDEX[code & 0x7fff] : undefined;
}

export { SHOP_BUNDLES };

/**
 * The public Kaspa REST API as a `ShopChainSource` (api.kaspa.org / api-tn10.kaspa.org). UNVERIFIED for covenants:
 * the `covenant_id` fields of inputs and outputs and a lineage's genesis lookup are this module's reading of the
 * REST API's `TxInput` / `TxOutput`; the first testnet purchase confirms or fixes
 * them here. `covenantGenesis` has no REST route known yet: it answers null (claims then wait) until one is chosen.
 */
export class KaspaRestShopSource implements ShopChainSource {
  readonly #base: string;
  readonly #fetch: typeof fetch;
  constructor(base: string, f: typeof fetch = fetch) {
    this.#base = base.replace(/\/$/, '');
    this.#fetch = f;
  }

  async #get(path: string): Promise<unknown | null> {
    const r = await this.#fetch(`${this.#base}${path}`, { signal: AbortSignal.timeout(8_000), headers: { accept: 'application/json' } });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`kaspa api ${r.status}`);
    return r.json();
  }

  #tx(j: Record<string, unknown>): CovTx {
    const ins = (Array.isArray(j['inputs']) ? j['inputs'] : []) as Record<string, unknown>[];
    const outs = (Array.isArray(j['outputs']) ? j['outputs'] : []) as Record<string, unknown>[];
    const cov = (v: unknown): string | null => (typeof v === 'string' && /^[0-9a-f]{64}$/.test(v) ? v : null);
    return {
      txid: String(j['transaction_id'] ?? ''), accepted: j['is_accepted'] === true,
      acceptingBlueScore: typeof j['accepting_block_blue_score'] === 'number' ? (j['accepting_block_blue_score'] as number) : null,
      inputs: ins.map((i) => ({ covenantId: cov(i['covenant_id']) })),
      outputs: outs.map((o) => ({ covenantId: cov(o['covenant_id']), spk: String(o['script_public_key'] ?? ''), amount: BigInt(String(o['amount'] ?? 0)) })),
      payload: typeof j['payload'] === 'string' ? (j['payload'] as string) : '',
    };
  }

  async tx(txid: string): Promise<CovTx | null> {
    const j = (await this.#get(`/transactions/${txid}?inputs=true&outputs=true`)) as Record<string, unknown> | null;
    return j ? this.#tx(j) : null;
  }

  async virtualBlueScore(): Promise<number> {
    const j = (await this.#get('/info/virtual-chain-blue-score')) as { blueScore?: unknown } | null;
    const v = Number(j?.blueScore);
    if (!Number.isFinite(v)) throw new Error('kaspa api: no blue score');
    return v;
  }

  async covenantGenesis(): Promise<{ txid: string; authorizingCovenantId: string | null } | null> {
    return null;
  }

  async genesisTx(): Promise<GenesisTxView | null> {
    return null; // no REST route for a covenant genesis with its bindings is known yet
  }

  async utxos(address: string): Promise<{ outpoint: string; amount: bigint; covenantId: string | null }[]> {
    const j = (await this.#get(`/addresses/${address}/utxos`)) as Record<string, unknown>[] | null;
    return (j ?? []).map((u) => {
      const o = (u['outpoint'] ?? {}) as Record<string, unknown>;
      const e = (u['utxoEntry'] ?? {}) as Record<string, unknown>;
      return { outpoint: `${String(o['transactionId'])}:${Number(o['index'])}`, amount: BigInt(String(e['amount'] ?? 0)), covenantId: typeof e['covenantId'] === 'string' ? (e['covenantId'] as string) : null };
    });
  }

  async history(address: string): Promise<CovTx[]> {
    const j = (await this.#get(`/addresses/${address}/full-transactions-page?limit=50&resolve_previous_outpoints=no`)) as Record<string, unknown>[] | null;
    return (j ?? []).map((t) => this.#tx(t));
  }
}
