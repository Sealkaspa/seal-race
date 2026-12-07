/**
 * The Seal Race shop's test world: deterministic test keys (never funded, test-only) for the admin, buyers and a
 * thief; a Shop cell on each network with its genesis catalogue; Lockers; fake funding.
 */
import { toHex } from '@kasseal/codec';
import { SHOP_KAS_DEFAULT, shopGenesisCatalogue, type LockerCell, type ShopCell, type ShopNetwork } from '../src/index.ts';
import { fakeFunding, fakeOutpoint, testKey } from './helpers.ts';

export const KAS = 100_000_000n;
export const admin = testKey(0xad00);
export const buyer = testKey(0xb0b0);
export const buyer2 = testKey(0xb0b1);
export const thief = testKey(0x7bef);
export const SHOP_ID = 'c0'.repeat(32);

export function shopCell(network: ShopNetwork = 'tn10', seed = 0x5a): ShopCell {
  return { network, outpoint: fakeOutpoint(seed), value: SHOP_KAS_DEFAULT, covenantId: SHOP_ID, catalogue: shopGenesisCatalogue(network, admin.xonly), daaScore: 1n };
}

export function ownedOf(...slots: number[]): Uint8Array {
  const o = new Uint8Array(32);
  for (const s of slots) o[s] = 1;
  return o;
}

export function lockerCell(owner: { xonly: Uint8Array } = buyer, owned: Uint8Array = ownedOf(2), seed = 0x1c): LockerCell {
  return { outpoint: fakeOutpoint(seed, 1), value: 200_000_000n, covenantId: toHex(Uint8Array.from({ length: 32 }, (_, i) => (seed + i) & 0xff)), state: { shopId: Uint8Array.from(Buffer.from(SHOP_ID, 'hex')), ownerPk: owner.xonly, owned, version: 1n }, daaScore: 1n };
}

export const buyerFunding = (amount = 2_000n * KAS, seed = 0xa1, who = buyer) => fakeFunding(who.address, amount, seed);
export const adminFunding = (amount = KAS, seed = 0xa2) => fakeFunding(admin.address, amount, seed);
