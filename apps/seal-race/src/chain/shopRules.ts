/**
 * The Shop contract's catalogue and price rule, as the client computes it before
 * the wallet opens: the price for this buyer, computed with the same function as the contract. Pure.
 *
 * Slots are the item codes, fixed forever and never reused: 1 test-gold, 2 galaxy, 3 beanie, 4 crown, 5 scarf,
 * 6 kaspa-chain, 7 fedora, 8 glasses, 9 jacket (reserved), 10 goggles. Bundle 0 is The Sutton Package {7, 8}.
 * A part you own comes off at its full price.
 */

export const SLOTS = 32;
export const BUNDLE_CODE = 0x8000;
/** The KAS a new Locker holds (the buyer's own, returned if they close it). */
export const LOCKER_KAS = 2;
/** The Shop cell's fixed value (paid once by the deployer). */
export const SHOP_KAS = 10;

export const SLOT_OF: Readonly<Record<string, number>> = Object.freeze({
  'test-gold-body': 1, 'galaxy-body': 2, 'beanie-head': 3, 'crown-head': 4, 'scarf-neck': 5, 'kaspa-chain-neck': 6,
  'fedora-head': 7, 'glasses-face': 8, 'jacket-body': 9, 'goggles-face': 10,
});
export const ITEM_OF_SLOT: Readonly<Record<number, string>> = Object.freeze(Object.fromEntries(Object.entries(SLOT_OF).map(([id, s]) => [s, id])));
export const BUNDLE_INDEX: Readonly<Record<string, number>> = Object.freeze({ 'sutton-package': 0 });

export interface Catalogue {
  version: number;
  /** Whole KAS per slot; 0 = not on sale. */
  prices: number[];
  bundles: { slots: number[]; priceKas: number }[];
}

/**
 * The testnet-10 catalogue at genesis (shop/v1/networks.json): Galaxy 750, Beanie 200, Ice
 * Crown 600, Gold Chain 400, Goggles 300, the Sutton Package 1,000 (its parts 500 each, sold only as the set in the
 * game). Not on sale: Gold Seal (1, earned), Racing Scarf (5, free starter), Puffer Jacket (9).
 */
export function defaultCatalogue(): Catalogue {
  const prices = new Array<number>(SLOTS).fill(0);
  const list: Record<number, number> = { 2: 750, 3: 200, 4: 600, 6: 400, 7: 500, 8: 500, 10: 300 };
  for (const [s, kas] of Object.entries(list)) prices[Number(s)] = kas;
  return { version: 1, prices, bundles: [{ slots: [7, 8], priceKas: 1000 }] };
}

export type Purchase = { kind: 0; index: number } | { kind: 1; index: number };

/** The receipt code of a purchase: the slot, or 0x8000 | bundle index. */
export const codeOf = (p: Purchase): number => (p.kind === 0 ? p.index : BUNDLE_CODE | p.index);

export const emptyOwned = (): Uint8Array => new Uint8Array(SLOTS);

/** The slots a purchase adds. */
export function slotsOf(p: Purchase, c: Catalogue): number[] {
  return p.kind === 0 ? [p.index] : (c.bundles[p.index]?.slots ?? []);
}

/**
 * The contract's price (whole KAS) for this buyer, or null when the contract would refuse:
 *   item s:   prices[s] > 0 and not owned
 *   bundle b: missing = partsAll − partsOwned > 0;  price = max(bundle.priceKas − partsOwned, ceil(missing / 2))
 */
export function contractPrice(p: Purchase, owned: Uint8Array, c: Catalogue): number | null {
  if (p.kind === 0) {
    const price = c.prices[p.index] ?? 0;
    return price > 0 && owned[p.index] === 0 ? price : null;
  }
  const b = c.bundles[p.index];
  if (!b || b.slots.length === 0) return null;
  let all = 0;
  let mine = 0;
  for (const s of b.slots) {
    const price = c.prices[s] ?? 0;
    if (price === 0) return null;
    all += price;
    if (owned[s]) mine += price;
  }
  const missing = all - mine;
  if (missing <= 0) return null;
  return Math.max(b.priceKas - mine, Math.ceil(missing / 2));
}

/** The Locker's owned flags after the purchase. */
export function ownedAfter(p: Purchase, owned: Uint8Array, c: Catalogue): Uint8Array {
  const out = owned.slice();
  for (const s of slotsOf(p, c)) out[s] = 1;
  return out;
}

/** The game's item ids a Locker owns (bundles show as their items). */
export function itemIdsOf(owned: Uint8Array): string[] {
  const ids: string[] = [];
  owned.forEach((v, s) => { if (v && ITEM_OF_SLOT[s]) ids.push(ITEM_OF_SLOT[s]); });
  return ids;
}

/** The purchase of a game item or bundle id, or null when it has no slot. */
export function purchaseOf(id: string): Purchase | null {
  if (id in BUNDLE_INDEX) return { kind: 1, index: BUNDLE_INDEX[id]! };
  if (id in SLOT_OF) return { kind: 0, index: SLOT_OF[id]! };
  return null;
}

/** Owned flags from the game's item ids (a test or a resumed claim). */
export function ownedOf(ids: Iterable<string>): Uint8Array {
  const o = emptyOwned();
  for (const id of ids) { const s = SLOT_OF[id]; if (s !== undefined) o[s] = 1; }
  return o;
}
