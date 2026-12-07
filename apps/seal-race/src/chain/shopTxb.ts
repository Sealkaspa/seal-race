/**
 * The Shop purchase through `@kasseal/txbuilder`'s Shop builders and the game server, installed with `setShopAdapter` when the server runs the Shop contract:
 *
 *   the cell, catalogue and fund   GET /play/shop/cell (the server reads lineage S; the catalogue state builds the program)
 *   the Locker                     GET /play/me → locker (the server's chain read, after a claim)
 *   build                          buildShopOpen / buildShopBuy at the current cell, from the wallet's coins
 *   sign                           the stand-in wallet's test key (signWithKeys, SIGHASH_ALL|ANYONECANPAY on a buy); a
 *                                  real extension signs through `signPskt`, which testnet-10 settles
 *   re-point                       repointShopPurchase (same signatures, the new Shop cell)
 *   submit                         the local dev server's fake node (`POST /play/dev/shop-submit`); on testnet the
 *                                  wallet broadcasts
 *   status                         POST /play/shop/claim: 'owned' once accepted and deep enough
 *
 * The Kaspa SDK (WASM, about 11 MB) loads only on the first purchase, never with the game.
 */
import type { LockerWire, ShopCellWire } from '@kasseal/seal-race-net';
import { chainApi, devChainApi, playApi } from '../identity/api.ts';
import type { Outpoint } from './codec.ts';
import { fromHex, toHex } from './crypto.ts';
import type { SubmitResult } from './fakeChain.ts';
import { askWallet } from './fakeRuntime.ts';
import type { LockerView, PurchaseSpec, ShopTxAdapter } from './shop.ts';
import type { Catalogue } from './shopRules.ts';

/** A purchase as the buy flow keeps it (JSON-safe: the signed transaction in its KIP-24 plain form). */
export interface TxbPurchase {
  kind: 'open' | 'buy' | 'close';
  txid: string;
  plain: Record<string, unknown>;
}

type Txb = typeof import('../../../../packages/txbuilder/src/shapes/shop.ts');
type Asm = typeof import('../../../../packages/txbuilder/src/assemble.ts');
type Sdk = typeof import('../../../../packages/txbuilder/src/sdk.ts');
let lib: Promise<{ shop: Txb; asm: Asm; sdk: Sdk; plainJson: (t: unknown) => Record<string, unknown> }> | null = null;

/** Load the builders and the Kaspa web SDK (WASM, through `@kassealhq/sdk/web`) once. */
function load(): Promise<{ shop: Txb; asm: Asm; sdk: Sdk; plainJson: (t: unknown) => Record<string, unknown> }> {
  lib ??= (async () => {
    const [shop, asm, sdk, kip24] = await Promise.all([
      import('../../../../packages/txbuilder/src/shapes/shop.ts'),
      import('../../../../packages/txbuilder/src/assemble.ts'),
      import('../../../../packages/txbuilder/src/sdk.ts'),
      import('../../../../packages/codec/src/kip24.ts'),
    ]);
    await sdk.installWebSdk('testnet-10');
    return { shop, asm, sdk, plainJson: (t: unknown) => kip24.plainTxToJson(t as Parameters<typeof kip24.plainTxToJson>[0]) };
  })();
  lib.catch(() => { lib = null; });
  return lib;
}

const outpointOf = (s: string): Outpoint => {
  const [txid, index] = s.split(':');
  return { txid: txid!, index: Number(index) };
};

/** The Shop's catalogue state (132 bytes: 08 version(8) 20 admin(32) 40 prices(64) 18 bundles(24)). */
function catalogueOf(hex: string): { version: bigint; adminPk: Uint8Array; prices: Uint8Array; bundles: Uint8Array } {
  const b = fromHex(hex);
  let v = 0n;
  for (let i = 8; i >= 1; i--) v = (v << 8n) | BigInt(b[i]!);
  return { version: v, adminPk: b.slice(10, 42), prices: b.slice(43, 107), bundles: b.slice(108, 132) };
}

/** The game's view of a catalogue (whole KAS per slot; bundles by index). */
function gameCatalogue(c: { version: bigint; prices: Uint8Array; bundles: Uint8Array }): Catalogue {
  const prices = Array.from({ length: 32 }, (_, s) => (c.prices[2 * s]! << 8) | c.prices[2 * s + 1]!);
  const bundles = Array.from({ length: 4 }, (_, i) => {
    const e = c.bundles.subarray(6 * i, 6 * i + 6);
    return { slots: Array.from(e.subarray(0, 4)).filter((x) => x !== 0), priceKas: (e[4]! << 8) | e[5]! };
  });
  return { version: Number(c.version), prices, bundles };
}

export interface TxbAdapterDeps {
  token(): string | null;
  owner(): string | null;
  /** The stand-in wallet's key (dev); null: a real extension. */
  walletSk(): Uint8Array | null;
}

export function txbuilderShopAdapter(deps: TxbAdapterDeps): ShopTxAdapter<TxbPurchase> {
  let cell: ShopCellWire | null = null;
  const built = new Map<string, import('../../../../packages/txbuilder/src/assemble.ts').AssembledTx>();
  const token = (): string => {
    const t = deps.token();
    if (!t) throw new Error('Sign in first.');
    return t;
  };
  const fetchCell = async (): Promise<ShopCellWire> => {
    cell = await chainApi.shopCell();
    if (!cell.catalogue || cell.cells.length === 0) throw new Error('The Shop is not open on this server.');
    return cell;
  };
  const shopCellOf = (w: ShopCellWire, at?: string) => {
    const c = at ? w.cells.find((x) => x.outpoint === at) ?? { outpoint: at, valueSompi: w.cells[0]!.valueSompi } : w.cells[w.cells.length - 1]!;
    return { network: 'tn10' as const, outpoint: outpointOf(c.outpoint), value: BigInt(c.valueSompi), covenantId: w.shopId, catalogue: catalogueOf(w.catalogue!), daaScore: 0n };
  };
  const lockerView = (l: LockerWire): LockerView => ({ outpoint: outpointOf(l.outpoint), covenant: l.id ?? '', owned: Uint8Array.from(l.owned), genesis: '', value: BigInt(l.valueSompi ?? '200000000') });
  const funding = async (need: bigint) => {
    const owner = deps.owner()!;
    const { p2pkScript } = await import('../../../../packages/txbuilder/src/assemble.ts');
    const spk = p2pkScript(owner);
    let u = (await devChainApi.utxos(token())).utxos;
    if (u.length === 0) { await devChainApi.faucet(token()); u = (await devChainApi.utxos(token())).utxos; }
    const out: { outpoint: Outpoint; amount: bigint; spk: Uint8Array; daaScore: bigint; address: string }[] = [];
    let sum = 0n;
    for (const x of u.sort((a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : -1))) {
      if (sum >= need) break;
      out.push({ outpoint: { txid: x.txid, index: x.index }, amount: BigInt(x.amount), spk, daaScore: 0n, address: owner });
      sum += BigInt(x.amount);
    }
    if (sum < need) throw new Error('Your wallet needs more KAS for this.');
    return out;
  };
  const wrap = (kind: TxbPurchase['kind'], b: import('../../../../packages/txbuilder/src/assemble.ts').AssembledTx, plainJson: (t: unknown) => Record<string, unknown>, asm: Asm): TxbPurchase => {
    built.set(b.txid, b);
    return { kind, txid: b.txid, plain: plainJson(asm.plainTx(b)) };
  };
  return {
    kind: 'txbuilder',
    route: () => 'pskt',
    fundAddress: () => cell?.fundAddress ?? '',
    async catalogue() {
      return gameCatalogue(catalogueOf((await fetchCell()).catalogue!));
    },
    async shopCell() {
      return shopCellOf(await fetchCell()).outpoint;
    },
    async locker() {
      const me = await playApi.me(token());
      return me.locker ? lockerView(me.locker) : null;
    },
    async build(spec: PurchaseSpec) {
      const { shop, asm, plainJson } = await load();
      const w = await fetchCell();
      const sc = shopCellOf(w);
      const need = BigInt(spec.priceKas) * 100_000_000n + (spec.locker ? 0n : 200_000_000n) + 10_000_000n;
      const f = await funding(need);
      const owner = deps.owner()!;
      if (!spec.locker) {
        const b = shop.buildShopOpen({ shop: sc, kind: spec.purchase.kind, index: spec.purchase.index, funding: f, changeAddress: owner, ownerAddress: owner, expectedPriceKas: spec.priceKas });
        return wrap('open', b.built, plainJson, asm);
      }
      const l = spec.locker;
      const lockerCell = { outpoint: l.outpoint, value: l.value, covenantId: l.covenant, daaScore: 0n, state: { shopId: fromHex(w.shopId), ownerPk: fromHex(spec.ownerPk), owned: l.owned, version: 1n } };
      const b = shop.buildShopBuy({ shop: sc, locker: lockerCell, kind: spec.purchase.kind, index: spec.purchase.index, funding: f, changeAddress: owner, expectedPriceKas: spec.priceKas });
      return wrap('buy', b.built, plainJson, asm);
    },
    async sign(tx, s) {
      const sk = deps.walletSk();
      if (!sk) throw new Error('Buying through the Shop contract needs PSKT signing in your wallet: testnet-10 settles it.');
      const ok = await askWallet({ title: s.title, rows: s.rows, note: 'Fake wallet: signed with its test key (SIGHASH_ALL|ANYONECANPAY on a buy), sent to the local game server\'s fake node.', approve: 'Approve' });
      if (!ok) return null;
      const { asm, sdk, plainJson } = await load();
      const b = built.get(tx.txid);
      if (!b) throw new Error('The purchase is no longer in this tab: start it again.');
      const key = new (sdk.sdk().PrivateKey)(toHex(sk));
      asm.signWithKeys(b, (slot) => (slot.kind === 'p2pk' || slot.kind === 'locker-owner' ? key : undefined));
      return { ...tx, plain: plainJson(asm.plainTx(b)) };
    },
    async repoint(tx, at) {
      if (tx.kind !== 'buy') return null;
      const { shop, asm, plainJson } = await load();
      const b = built.get(tx.txid);
      if (!b) return null;
      try {
        return wrap('buy', shop.repointShopPurchase(b, shopCellOf(await fetchCell(), `${at.txid}:${at.index}`)), plainJson, asm);
      } catch {
        return null;
      }
    },
    async submit(tx): Promise<SubmitResult> {
      try {
        const r = await fetchJson('/dev/shop-submit', token(), { tx: tx.plain });
        return { ok: true, txid: String(r['txid']) };
      } catch (e) {
        const err = e as { code?: string; detail?: string };
        if (err.code === 'shop-moved' && err.detail) return { ok: false, code: 'shop-moved', detail: 'The Shop cell was spent by another purchase.', shopCell: outpointOf(err.detail) };
        if (err.code === 'offline') return { ok: false, code: 'node-down', detail: 'The game server cannot be reached.' };
        return { ok: false, code: 'refused', detail: err.detail ?? 'refused' };
      }
    },
    async status(txid) {
      try {
        const r = await chainApi.claim(token(), txid);
        return r.status === 'owned' ? 'accepted' : 'pending';
      } catch {
        return 'pending';
      }
    },
    async buildClose() {
      throw new Error('Close Locker comes with testnet-10 (the local dev Shop keeps Lockers open).');
    },
  };
}

/** POST to `/play<path>`; throws `{ code, detail }` on an error answer. */
async function fetchJson(path: string, token: string, body: unknown): Promise<Record<string, unknown>> {
  const { statsUrl } = await import('../net/config');
  let r: Response;
  try {
    r = await fetch(`${statsUrl().replace(/\/stats$/, '/play')}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  } catch {
    throw { code: 'offline', detail: 'offline' };
  }
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw { code: String(j['error'] ?? 'error'), detail: String(j['detail'] ?? '') };
  return j;
}
