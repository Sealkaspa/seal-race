/**
 * Shared test vectors: the same inputs give the same bytes in this library, the game server and the tab. The vectors
 * were produced with the covenant VM during development (that harness is not part of this repository). The test keys
 * are throwaway numbers (never funded, test-only), the same scalars the txbuilder's test helpers use
 * (`testKey(0x5e55)` …), so its transactions and ours can be compared byte for byte.
 *
 * `expect` holds the frozen answers; `packages/seal-race-net` tests rebuild them here and through `@kasseal/txbuilder`.
 */
import { fromHex } from '@kasseal/codec';
import type { DepositState } from './raceDeposit.ts';
import type { DepositCoin } from './shapes.ts';
import { xOnlyPublicKey } from './sign.ts';

const scalar = (n: number): Uint8Array => fromHex(n.toString(16).padStart(64, '0'));

/** Test secrets (32-byte scalars). Never use them for anything but tests. */
export const TEST_SECRETS = Object.freeze({
  session: scalar(0x5e55),
  player: scalar(0x91a7),
  sponsor: scalar(0x5b05),
  thief: scalar(0x7bef),
});

/** The address vector (produced with the covenant VM): this state's P2SH script. */
export const ADDRESS_VECTOR = Object.freeze({
  state: {
    sessionKey: fromHex('a92c9b7cac68758de5783ed8e5123598e4ad137091e42987d3bad8a08e35bf3d'),
    ownerPk: fromHex('4f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa'),
    depositId: new Uint8Array(16).fill(0x10),
    expiryDaa: 1_000_000n,
  } satisfies DepositState,
  spk: 'aa207f2a7dc5b7d3c2b4eaa4f5052cfbb8fa1d78c807d58e075d7673833b3fed842087',
});

/** The test world's deposit (`stateFor(player)`, `coin()`): expiry 5,000,000, id 0x42…, coin d0…d0:0. */
export const WORLD = Object.freeze({
  expiryDaa: 5_000_000n,
  depositIdByte: 0x42,
  coinOutpoint: { txid: 'd0'.repeat(32), index: 0 },
  coinValue: 50_000_000n,
});

/** Payload vectors (hex), each with the fields it encodes. */
export const PAYLOAD_VECTORS = Object.freeze({
  moves: {
    fields: { raceId: '07'.repeat(16), seat: 3, k: 1, moves: [{ tick: 180, action: 0 }, { tick: 240, action: 2 }, { tick: 300, action: 1 }] },
    hex: '4b470108070707070707070707070707070707070300010300b40000f002012c01',
  },
  chatPreset: {
    roomSalt: '5a'.repeat(16), address: 'kaspatest:qqmwvmgmu5uhfqemc4njqg8rrlejcahmzhns52ndd2w99ejd6806z4t9xhwfk', seq: 7, line: { text: '', q: 1 },
    hex: '4b47010b0b6559139741a66f00070101',
  },
  chatTyped: {
    roomSalt: '5a'.repeat(16), address: 'kaspatest:qqmwvmgmu5uhfqemc4njqg8rrlejcahmzhns52ndd2w99ejd6806z4t9xhwfk', seq: 8, line: { text: 'gg wp' },
    hex: '4b47010b0b6559139741a66f0008004bb62b63d7f3f27a96eb72901c662d2a9bea57ad5077bbb268b9b140fdb7bb9a',
  },
  shopReceipt: {
    fields: { code: 0x8000, priceKas: 150, owned: [7, 8] },
    hex: '4b470109800000960000000000000001010000000000000000000000000000000000000000000000',
  },
  catalogue: { version: 2, hex: '4b47010c0002' },
  emote: { roomSalt: '5a'.repeat(16), emotes: [{ seq: 7, emote: 1 }], hex: '4b47010d0b6559139741a66f000701' },
  emotesMerged: { roomSalt: '5a'.repeat(16), emotes: [{ seq: 9, emote: 0 }, { seq: 10, emote: 2 }, { seq: 12, emote: 0 }], hex: '4b47010d0b6559139741a66f000900000a02000c00' },
  tip: { raceId: '07'.repeat(16), toSeat: 4, hex: '4b47010a0707070707070707070707070707070704' },
});

/** The record payload of the transaction vectors: 12 moves (tick 100 + i, action i mod 8) for raceId 07…, seat 3, k 1. */
export const RECORD_PAYLOAD_VECTOR = '4b4701080707070707070707070707070707070703' + '00010c' + Array.from({ length: 12 }, (_, i) => (100 + i).toString(16).padStart(4, '0') + (i % 8).toString(16).padStart(2, '0')).join('');

/**
 * Transaction vectors from WORLD (`worldCoin()`, owner = the player; record payload RECORD_PAYLOAD_VECTOR), floor feerate unless named:
 * the txid, the exact fee and the binding mass, and the masses measured in the covenant VM (record 2,364 g).
 *   reclaim: the owner's 1 KAS UTXO a5…a5:0; deposit: the payer's 2 KAS UTXO a1…a1:0 with change; deposit-exact: a
 *   0.525 KAS UTXO, no change (the rest is the fee).
 */
export const TX_VECTORS = Object.freeze({
  record: { txid: '7be1419ae40f3eb2afa034c5a15e1b39f0812b1e752e213aa003db8def86d485', fee: 236_400n, mass: 2364 },
  record200: { txid: 'c4bd35417089829cc2d9eafb944f9658525a802c5225dc4c949cd5b453d4bd7c', fee: 472_800n, mass: 2364 },
  withdraw: { txid: '7f5473c97482e22f5cb5c8bdc81e6c021364a7a18974ca57e062355d103d6499', fee: 229_300n, mass: 2293 },
  refundExpired: { txid: '21cd04c6c918734bbc8e3ae9ff5e21f24c3c8e670e871a1343aefeb161e4397c', fee: 153_400n, mass: 1534 },
  reclaim: { txid: '07fce285f192852ba2222875fc4d18c6c0bd3fdf49317ba70b49a5c1f55e8974', fee: 286_000n, mass: 2860 },
  deposit: { txid: 'bb0e5373e915e5fcd54481634fe4218870fdda42cf2c602a06b78e373d12ca74', fee: 2_176_400n, mass: 21764 },
  depositExact: { txid: '1f15e553751761d763a8b3af4a3f252a6dd86fa59b97eb308128a170ca0ab7e8', fee: 2_500_000n, mass: 1737 },
} as const);

/** WORLD's deposit state: the test session key, owned by the test player (or the test sponsor). */
export function worldState(owner: 'player' | 'sponsor' = 'player'): DepositState {
  return { sessionKey: xOnlyPublicKey(TEST_SECRETS.session), ownerPk: xOnlyPublicKey(TEST_SECRETS[owner]), depositId: new Uint8Array(16).fill(WORLD.depositIdByte), expiryDaa: WORLD.expiryDaa };
}

/** WORLD's 0.5 KAS coin at d0…d0:0. */
export function worldCoin(owner: 'player' | 'sponsor' = 'player'): DepositCoin {
  return { outpoint: WORLD.coinOutpoint, value: WORLD.coinValue, state: worldState(owner) };
}
