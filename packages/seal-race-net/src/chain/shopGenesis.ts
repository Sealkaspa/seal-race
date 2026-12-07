/**
 * Shop and Locker programs from their templates, and the one-time check of the Shop's genesis. A KIP-20 genesis is not validated by its own covenant, so before the
 * server trusts lineage S it checks the published genesis transaction once: exactly one output bound to S, that
 * output's covenant id recomputed with the KIP-20 rule from its authorising input, and its script the Shop of this
 * network's build with the expected genesis catalogue. The suffixes come from
 * `packages/contracts/shop/v1/artifacts/manifest.json` (`locker.suffix.hex`, `shop.networks.<net>.suffix.hex`).
 *
 * Locker = `6b | 20 shopId | 20 ownerPk | 20 owned(32) | 08 version(u64 LE) | suffix` (108-byte state);
 * Shop   = `6b | 08 version(u64 LE) | 20 adminPk | 40 prices(32 × u16 BE) | 18 bundles(4 × {parts[4], price u16 BE}) | suffix`.
 */
import { bytesEqual, concat, covenantIdKip20, fromHex, p2shScript, toHex } from '@kasseal/codec';
import type { Outpoint } from './tx.ts';

function le8(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  let x = v;
  for (let i = 0; i < 8; i++) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

function fixed(b: Uint8Array, n: number, what: string): Uint8Array {
  if (b.length !== n) throw new Error(`${what} is ${b.length} bytes, not ${n}`);
  return b;
}

export interface LockerState {
  readonly shopId: Uint8Array;
  readonly ownerPk: Uint8Array;
  /** 32 flags, 0 or 1 (slot = item code). */
  readonly owned: Uint8Array;
  readonly version: bigint;
}

export function lockerProgram(s: LockerState, suffixHex: string): Uint8Array {
  for (const f of s.owned) if (f > 1) throw new Error('owned flags are 0 or 1');
  return concat(
    Uint8Array.of(0x6b, 0x20), fixed(s.shopId, 32, 'shopId'), Uint8Array.of(0x20), fixed(s.ownerPk, 32, 'ownerPk'), Uint8Array.of(0x20), fixed(s.owned, 32, 'owned'),
    Uint8Array.of(0x08), le8(s.version), fromHex(suffixHex),
  );
}

/** The Locker's P2SH script (35 bytes). */
export function lockerScript(s: LockerState, suffixHex: string): Uint8Array {
  return p2shScript(lockerProgram(s, suffixHex));
}

export interface ShopState {
  readonly version: bigint;
  readonly adminPk: Uint8Array;
  /** 64 bytes: 32 × u16 BE KAS. */
  readonly prices: Uint8Array;
  /** 24 bytes: 4 × {parts[4], price u16 BE}. */
  readonly bundles: Uint8Array;
}

export function shopProgram(s: ShopState, suffixHex: string): Uint8Array {
  return concat(
    Uint8Array.of(0x6b, 0x08), le8(s.version), Uint8Array.of(0x20), fixed(s.adminPk, 32, 'adminPk'), Uint8Array.of(0x40), fixed(s.prices, 64, 'prices'),
    Uint8Array.of(0x18), fixed(s.bundles, 24, 'bundles'), fromHex(suffixHex),
  );
}

export function shopScript(s: ShopState, suffixHex: string): Uint8Array {
  return p2shScript(shopProgram(s, suffixHex));
}

/** The genesis transaction as the check reads it (from a node or an explorer). */
export interface GenesisTxView {
  readonly inputs: readonly { readonly outpoint: Outpoint }[];
  readonly outputs: readonly {
    readonly value: bigint;
    /** Version 0 script. */
    readonly spk: Uint8Array;
    /** The output's covenant binding, or null. */
    readonly covenant: { readonly authorizingInput: number; readonly covenantId: string } | null;
  }[];
}

/**
 * Check a Shop genesis once. Returns why it is not the published Shop of lineage
 * `shopId`, or undefined when it is: exactly one output bound to `shopId`; that id equals KIP-20 over the authorising
 * input's outpoint and that one output; its script is `expectedShopSpk` (the network's Shop with the genesis catalogue).
 */
export function verifyShopGenesis(tx: GenesisTxView, shopId: string, expectedShopSpk: Uint8Array): string | undefined {
  const bound = tx.outputs.map((o, index) => ({ o, index })).filter(({ o }) => o.covenant?.covenantId === shopId);
  if (bound.length !== 1) return `${bound.length} outputs are bound to the Shop lineage (exactly one allowed)`;
  const { o, index } = bound[0]!;
  const auth = tx.inputs[o.covenant!.authorizingInput];
  if (!auth) return 'the authorising input does not exist';
  // every output the same input authorises is part of the genesis group: a second one would be a backdoor cell
  const group = tx.outputs.map((x, i) => ({ x, i })).filter(({ x }) => x.covenant?.authorizingInput === o.covenant!.authorizingInput);
  if (group.length !== 1) return 'the genesis group has more than one member';
  const id = covenantIdKip20(auth.outpoint.txid, auth.outpoint.index, [{ index, value: o.value, scriptVersion: 0, script: o.spk }]);
  if (id !== shopId) return `the recomputed lineage id ${id} is not ${shopId}`;
  if (!bytesEqual(o.spk, expectedShopSpk)) return 'the Shop cell is not this network\'s Shop build with the published catalogue';
  return undefined;
}

export { toHex as shopHex };
