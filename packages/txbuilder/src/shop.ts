/**
 * Seal Race shop (packages/contracts/shop/v1: shop.sil, locker.sil): the programs,
 * their state codecs, the catalogue rule, the price rule and the payload codec of kinds 09 (purchase receipt) and 0C
 * (catalogue record). Testnet-10 first; nothing here holds or derives a key.
 *
 * Programs: `6b || state || suffix`. The Locker's state (108 B) is `20 shopId | 20 ownerPk | 20 owned | 08 version(LE)`;
 * the Shop's (132 B) is `08 version(LE) | 20 adminPk | 40 prices(64) | 18 bundles(24)`. The Shop's suffix carries the
 * fund's script, so each network has its own Shop build (`SHOP_BUILDS`, copied from the committed manifest).
 *
 * Payload kind registry: every Seal Race payload starts `KG 01 <kind>`;
 * 01-05 race anchors, 08 move batches, 09 shop receipts, 0A tips, 0B chat, 0C catalogue changes. Integers big-endian.
 */

import { bytesEqual, concat, fromHex, isXOnlyPubkey, p2shScript, toHex } from '@kasseal/codec';
import type { Outpoint } from './assemble.ts';
import { LOCKER_SUFFIX_HEX, LOCKER_TAGS, LOCKER_TEMPLATE_HASH, SHOP_BUILDS, SHOP_TAGS } from './shop-programs.ts';

export { LOCKER_SUFFIX_HEX, LOCKER_TAGS, LOCKER_TEMPLATE_HASH, SHOP_BUILDS, SHOP_TAGS };

export type ShopNetwork = keyof typeof SHOP_BUILDS;

/* constants of shop.sil / locker.sil (checked against the manifest by test/shop.test.ts) */
export const SHOP_SLOTS = 32;
export const SHOP_BUNDLES = 4;
export const SHOP_SOMPI_PER_KAS = 100_000_000n;
export const SHOP_PRICE_MIN_KAS = 1;
export const SHOP_LOCKER_KAS = 200_000_000n;
export const SHOP_LOCKER_VERSION = 1n;
export const SHOP_RETIRE_FEE_CAP = 5_000_000n;
export const SHOP_CLOSE_FEE_CAP = 1_000_000n;
export const SHOP_BUNDLE_CODE = 0x8000;
export const SHOP_RECEIPT_LEN = 40;
export const SHOP_CATALOGUE_RECORD_LEN = 6;
export const SHOP_MAX_OUTPUTS = 4;
/** The recommended Shop cell value (paid once by the deployer at genesis; not enforced by the program). */
export const SHOP_KAS_DEFAULT = 1_000_000_000n;
export const SHOP_LOCKER_STATE_LEN = 108;
export const SHOP_STATE_LEN = 132;
export const SHOP_PREFIX = Uint8Array.of(0x6b);

/**
 * Compute budgets per input role, units of 100 grams (measured in the covenant VM during development: the measured
 * minimum + 1 is at most 6 for buy and open, 14 for setCatalogue with a full menu, 11 for retire, 10 for the Locker).
 */
export const BUDGETS_SHOP = Object.freeze({ shopBuy: 8, shopOpen: 8, shopSetCatalogue: 18, shopRetire: 14, locker: 12, p2pk: 11 });

/* -------------------------------------------------------------------------- */
/* state                                                                       */
/* -------------------------------------------------------------------------- */

/** The Shop's state: the catalogue. */
export interface ShopCatalogue {
  readonly version: bigint;
  readonly adminPk: Uint8Array;
  /** 32 x u16 big-endian whole KAS; 0 = not on sale; slot 0 unused. */
  readonly prices: Uint8Array;
  /** 4 x { parts byte[4] (ascending slots, then zeros), price u16 big-endian }. */
  readonly bundles: Uint8Array;
}

/** A Locker's state. */
export interface LockerState {
  readonly shopId: Uint8Array;
  readonly ownerPk: Uint8Array;
  /** One byte per slot, 0 or 1. */
  readonly owned: Uint8Array;
  readonly version: bigint;
}

/** A live Shop cell of lineage `covenantId`. */
export interface ShopCell {
  readonly network: ShopNetwork;
  readonly outpoint: Outpoint;
  readonly value: bigint;
  readonly covenantId: string;
  readonly catalogue: ShopCatalogue;
  readonly daaScore: bigint;
}

/** A live Locker cell of lineage `covenantId`. */
export interface LockerCell {
  readonly outpoint: Outpoint;
  readonly value: bigint;
  readonly covenantId: string;
  readonly state: LockerState;
  readonly daaScore: bigint;
}

function le8(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  let x = BigInt.asUintN(64, v);
  for (let i = 0; i < 8; i++) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

function readLe8(b: Uint8Array): bigint {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[i]!);
  return BigInt.asIntN(64, v);
}

export function shopPriceAt(prices: Uint8Array, slot: number): number {
  return (prices[2 * slot]! << 8) | prices[2 * slot + 1]!;
}

function bundleOf(bundles: Uint8Array, k: number): { parts: number[]; price: number } {
  const b = bundles.subarray(6 * k, 6 * k + 6);
  return { parts: [b[0]!, b[1]!, b[2]!, b[3]!], price: (b[4]! << 8) | b[5]! };
}

/** shop.sil requireCatalogue (and the sizes): a reason the program would refuse this menu, or undefined. */
export function shopCatalogueProblem(prices: Uint8Array, bundles: Uint8Array): string | undefined {
  if (prices.length !== 64 || bundles.length !== 24) return 'prices are 64 bytes and bundles 24';
  if (shopPriceAt(prices, 0) !== 0) return 'slot 0 is never on sale';
  for (let k = 0; k < SHOP_BUNDLES; k++) {
    const { parts, price } = bundleOf(bundles, k);
    if (parts[0] === 0) {
      if (parts.some((p) => p !== 0) || price !== 0) return `bundle ${k}: an empty bundle has no parts and price 0`;
      continue;
    }
    const seen = parts.filter((p) => p !== 0);
    if (parts.slice(0, seen.length).some((p, i) => p !== seen[i])) return `bundle ${k}: parts first, then zeros`;
    for (let i = 1; i < seen.length; i++) if (seen[i]! <= seen[i - 1]!) return `bundle ${k}: parts in strictly ascending order`;
    let sum = 0;
    for (const p of seen) {
      if (p >= SHOP_SLOTS || shopPriceAt(prices, p) === 0) return `bundle ${k}: part ${p} is not on sale`;
      sum += shopPriceAt(prices, p);
    }
    if (2 * price < sum) return `bundle ${k}: price below half its parts`;
  }
  return undefined;
}

/** A reason a catalogue state cannot be encoded or would be refused, or undefined. */
export function shopCatalogueStateProblem(c: ShopCatalogue): string | undefined {
  if (typeof c.version !== 'bigint' || c.version < 0n || c.version > 0xffffn) return 'version is not a u16';
  if (c.adminPk.length !== 32 || !isXOnlyPubkey(c.adminPk)) return 'adminPk is not an x-only Schnorr key';
  return shopCatalogueProblem(c.prices, c.bundles);
}

export function lockerStateProblem(s: LockerState): string | undefined {
  if (s.shopId.length !== 32) return 'shopId is not 32 bytes';
  if (s.ownerPk.length !== 32 || !isXOnlyPubkey(s.ownerPk)) return 'ownerPk is not an x-only Schnorr key';
  if (s.owned.length !== 32 || s.owned.some((b) => b > 1) || s.owned[0] !== 0) return 'owned is not 32 flags of 0 or 1 with slot 0 clear';
  if (s.version !== SHOP_LOCKER_VERSION) return `version ${s.version} is not ${SHOP_LOCKER_VERSION}`;
  return undefined;
}

export function encodeShopState(c: ShopCatalogue): Uint8Array {
  if (c.adminPk.length !== 32 || c.prices.length !== 64 || c.bundles.length !== 24) throw new Error('shop state: field sizes');
  return concat(Uint8Array.of(0x08), le8(c.version), Uint8Array.of(0x20), c.adminPk, Uint8Array.of(0x40), c.prices, Uint8Array.of(0x18), c.bundles);
}

export function encodeLockerState(s: LockerState): Uint8Array {
  if (s.shopId.length !== 32 || s.ownerPk.length !== 32 || s.owned.length !== 32) throw new Error('locker state: field sizes');
  return concat(Uint8Array.of(0x20), s.shopId, Uint8Array.of(0x20), s.ownerPk, Uint8Array.of(0x20), s.owned, Uint8Array.of(0x08), le8(s.version));
}

export function shopProgram(network: ShopNetwork, c: ShopCatalogue): Uint8Array {
  return concat(SHOP_PREFIX, encodeShopState(c), fromHex(SHOP_BUILDS[network].suffix));
}

export function lockerProgram(s: LockerState): Uint8Array {
  return concat(SHOP_PREFIX, encodeLockerState(s), fromHex(LOCKER_SUFFIX_HEX));
}

export const shopScript = (network: ShopNetwork, c: ShopCatalogue): Uint8Array => p2shScript(shopProgram(network, c));
export const lockerScript = (s: LockerState): Uint8Array => p2shScript(lockerProgram(s));

/** The fund's P2PK script compiled into a network's Shop (34 bytes, version 0). */
export function shopFundScript(network: ShopNetwork): Uint8Array {
  return fromHex(SHOP_BUILDS[network].fundScript);
}

/** The catalogue of a Shop program, or undefined when `program` is not that network's Shop. */
export function decodeShopProgram(network: ShopNetwork, program: Uint8Array): ShopCatalogue | undefined {
  const suffix = fromHex(SHOP_BUILDS[network].suffix);
  if (program.length !== 1 + SHOP_STATE_LEN + suffix.length || program[0] !== 0x6b || !bytesEqual(program.subarray(1 + SHOP_STATE_LEN), suffix)) return undefined;
  const s = program.subarray(1, 1 + SHOP_STATE_LEN);
  if (s[0] !== 0x08 || s[9] !== 0x20 || s[42] !== 0x40 || s[107] !== 0x18) return undefined;
  return { version: readLe8(s.subarray(1, 9)), adminPk: s.slice(10, 42), prices: s.slice(43, 107), bundles: s.slice(108, 132) };
}

/** The state of a Locker program, or undefined when `program` is not one (or its state is not well formed). */
export function decodeLockerProgram(program: Uint8Array): LockerState | undefined {
  const suffix = fromHex(LOCKER_SUFFIX_HEX);
  if (program.length !== 1 + SHOP_LOCKER_STATE_LEN + suffix.length || program[0] !== 0x6b || !bytesEqual(program.subarray(1 + SHOP_LOCKER_STATE_LEN), suffix)) return undefined;
  const s = program.subarray(1, 1 + SHOP_LOCKER_STATE_LEN);
  if (s[0] !== 0x20 || s[33] !== 0x20 || s[66] !== 0x20 || s[99] !== 0x08) return undefined;
  const st: LockerState = { shopId: s.slice(1, 33), ownerPk: s.slice(34, 66), owned: s.slice(67, 99), version: readLe8(s.subarray(100, 108)) };
  return lockerStateProblem(st) === undefined ? st : undefined;
}

/** A network's genesis catalogue (networks.json) for an admin key, version 1. */
export function shopGenesisCatalogue(network: ShopNetwork, adminPk: Uint8Array): ShopCatalogue {
  const b = SHOP_BUILDS[network];
  return { version: 1n, adminPk, prices: fromHex(b.genesisPrices), bundles: fromHex(b.genesisBundles) };
}

/* -------------------------------------------------------------------------- */
/* the price rule (shop.sil quote)                                             */
/* -------------------------------------------------------------------------- */

export interface ShopQuote {
  /** Whole KAS. */
  readonly priceKas: number;
  /** The receipt's item code: the slot, or 0x8000 | bundle index. */
  readonly code: number;
  readonly newOwned: Uint8Array;
}

/**
 * The price the program charges for `kind` 0 (one item, slot `index`) or 1 (bundle `index`) given the buyer's owned
 * flags, or undefined when the program refuses the purchase (nothing to buy). Bundles: max(price - partsOwned,
 * ceil(missing / 2)), 5.4.
 */
export function shopQuote(c: Pick<ShopCatalogue, 'prices' | 'bundles'>, kind: 0 | 1, index: number, owned: Uint8Array): ShopQuote | undefined {
  if (owned.length !== 32 || !Number.isInteger(index)) return undefined;
  if (kind === 0) {
    if (index < 1 || index >= SHOP_SLOTS) return undefined;
    const p = shopPriceAt(c.prices, index);
    if (p === 0 || owned[index] !== 0) return undefined;
    const n = owned.slice();
    n[index] = 1;
    return { priceKas: p, code: index, newOwned: n };
  }
  if (index < 0 || index >= SHOP_BUNDLES) return undefined;
  const { parts, price } = bundleOf(c.bundles, index);
  const ps = parts.filter((p) => p !== 0);
  if (ps.some((p) => p >= SHOP_SLOTS)) return undefined;
  const all = ps.reduce((a, p) => a + shopPriceAt(c.prices, p), 0);
  const have = ps.filter((p) => owned[p] === 1).reduce((a, p) => a + shopPriceAt(c.prices, p), 0);
  const missing = all - have;
  if (missing <= 0) return undefined;
  const n = owned.slice();
  for (const p of ps) n[p] = 1;
  return { priceKas: Math.max(price - have, Math.ceil(missing / 2)), code: SHOP_BUNDLE_CODE + index, newOwned: n };
}

/* -------------------------------------------------------------------------- */
/* payload codec: KG 01 09 (receipt), KG 01 0C (catalogue record)              */
/* -------------------------------------------------------------------------- */

export const SEAL_RACE_PAYLOAD_PREFIX = Uint8Array.of(0x4b, 0x47, 0x01);
export const SEAL_RACE_PAYLOAD_KIND = Object.freeze({ shopReceipt: 0x09, catalogue: 0x0c });

export interface ShopReceipt {
  readonly code: number;
  readonly priceKas: number;
  readonly newOwned: Uint8Array;
}

function u16(v: number, what: string): Uint8Array {
  if (!Number.isInteger(v) || v < 0 || v > 0xffff) throw new Error(`${what} ${v} is not a u16`);
  return Uint8Array.of(v >> 8, v & 0xff);
}

export function encodeShopReceipt(r: ShopReceipt): Uint8Array {
  if (r.newOwned.length !== 32) throw new Error('newOwned is not 32 bytes');
  return concat(SEAL_RACE_PAYLOAD_PREFIX, Uint8Array.of(SEAL_RACE_PAYLOAD_KIND.shopReceipt), u16(r.code, 'code'), u16(r.priceKas, 'price'), r.newOwned);
}

/**
 * Strict decode of a purchase receipt: exactly 40 bytes, `KG 01 09`, an item code 1..31 or a bundle code 0x8000..0x8003,
 * a price of at least 1 KAS, owned flags of 0 or 1 with slot 0 clear, and the bought item's flag set. Anything else is
 * undefined (never a partial receipt).
 */
export function decodeShopReceipt(p: Uint8Array): ShopReceipt | undefined {
  if (p.length !== SHOP_RECEIPT_LEN || p[0] !== 0x4b || p[1] !== 0x47 || p[2] !== 0x01 || p[3] !== SEAL_RACE_PAYLOAD_KIND.shopReceipt) return undefined;
  const code = (p[4]! << 8) | p[5]!;
  const priceKas = (p[6]! << 8) | p[7]!;
  const newOwned = p.slice(8, 40);
  const item = code >= 1 && code < SHOP_SLOTS;
  const bundle = code >= SHOP_BUNDLE_CODE && code < SHOP_BUNDLE_CODE + SHOP_BUNDLES;
  if (!item && !bundle) return undefined;
  if (priceKas < SHOP_PRICE_MIN_KAS) return undefined;
  if (newOwned.some((b) => b > 1) || newOwned[0] !== 0) return undefined;
  if (item && newOwned[code] !== 1) return undefined;
  return { code, priceKas, newOwned };
}

export function encodeCatalogueRecord(version: bigint): Uint8Array {
  if (version < 1n || version > 0xffffn) throw new Error(`catalogue version ${version} is not 1..65535`);
  return concat(SEAL_RACE_PAYLOAD_PREFIX, Uint8Array.of(SEAL_RACE_PAYLOAD_KIND.catalogue), u16(Number(version), 'version'));
}

/** Strict decode of a catalogue record: exactly 6 bytes, `KG 01 0C`, a version of at least 2 (genesis is 1). */
export function decodeCatalogueRecord(p: Uint8Array): { readonly version: bigint } | undefined {
  if (p.length !== SHOP_CATALOGUE_RECORD_LEN || p[0] !== 0x4b || p[1] !== 0x47 || p[2] !== 0x01 || p[3] !== SEAL_RACE_PAYLOAD_KIND.catalogue) return undefined;
  const v = (p[4]! << 8) | p[5]!;
  return v >= 2 ? { version: BigInt(v) } : undefined;
}

/** Hex of a Shop or Locker state, for logs. */
export const shopStateHex = (c: ShopCatalogue): string => toHex(encodeShopState(c));
export const lockerStateHex = (s: LockerState): string => toHex(encodeLockerState(s));
