/**
 * The adapter between the game and the shared chain library, `@kasseal/seal-race-net/chain`: the payload codecs of the one kind registry and the RaceDeposit address come from it, so the tab writes
 * byte for byte what the server checks and the shared vectors pin.
 *
 *   KG 01 08  moves         raceId(16) | seat | k(u16) | n | n × (tick u16, action u8)   (every-move mode: n = 1)
 *   KG 01 0B  chat record   roomTag(8) | seq(u16) | kind | body (fingerprint or id)
 *   KG 01 09  shop receipt  code(u16) | priceKas(u16) | newOwned(32)
 *
 * The transactions below are the fake chain's model (local development): kind, inputs by outpoint, outputs by address. With
 * the node route the tab builds the library's real shapes instead (`buildRecord`, `buildWithdraw`,
 * `buildReclaim`, `buildRefundExpired`, `signInput`) and sends them as `chainTx`; `build.ts` is the one file to swap.
 */
import { encodeAddress } from '../../../../packages/txbuilder/src/wallet/address.ts';
import {
  chatPayloadFor, decodeMoves, decodeShopReceipt as libDecodeReceipt, depositAddress as libDepositAddress, encodeMoves, encodeShopReceipt as libEncodeReceipt,
  MOVES_HEADER_LEN, MOVES_PER_BATCH_MAX, roomTag,
} from '@kasseal/seal-race-net/chain';
import { blake2b, concat, fromHex, toHex } from './crypto.ts';

/** The most moves one record can carry (255-byte payload cap). */
export const MAX_MOVES_PER_BATCH = MOVES_PER_BATCH_MAX;
export const BATCH_HEADER = MOVES_HEADER_LEN;

export interface Move { tick: number; action: number }

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/** `KG 01 08`: moves (one, in every-move mode; several in a window or a catch-up). */
export function encodeBatch(raceId: Uint8Array, seat: number, k: number, moves: readonly Move[]): Uint8Array {
  return encodeMoves({ raceId, seat, k: k & 0xffff, moves: moves.map((m) => ({ tick: Math.max(0, Math.min(0xffff, m.tick)), action: m.action })) });
}

export function decodeBatch(p: Uint8Array): { raceId: Uint8Array; seat: number; k: number; moves: Move[] } | null {
  try {
    const m = decodeMoves(p);
    return { raceId: m.raceId, seat: m.seat, k: m.k, moves: m.moves.map((x) => ({ tick: x.tick, action: x.action })) };
  } catch {
    return null;
  }
}

/** The race's 16-byte chain id (`RaceInfo.chainRace` from the server; local development: hashed from room and race). */
export function raceIdBytes(room: string, raceNo: number): Uint8Array {
  return blake2b(utf8(`seal-race/${room}/${raceNo}`), { outLen: 16 });
}

export const roomTagOf = roomTag;

/** `KG 01 0B`: a chat record. Typed text never goes on chain: only its fingerprint; presets and emotes as their id. */
export function encodeChat(roomSalt: Uint8Array, seq: number, line: { kind: 0; address: string; text: string } | { kind: 1 | 2; id: number }): Uint8Array {
  if (line.kind === 0) return chatPayloadFor(roomSalt, line.address, seq & 0xffff, { text: line.text });
  return chatPayloadFor(roomSalt, '', seq & 0xffff, line.kind === 1 ? { text: '', q: line.id } : { text: '', e: line.id });
}

/** `KG 01 09`: a shop receipt (40 bytes). `code`: item slot 1..31, or 0x8000 | bundle index. */
export function encodeShopReceipt(code: number, priceKas: number, newOwned: Uint8Array): Uint8Array {
  return libEncodeReceipt({ code, priceKas, newOwned });
}

export function decodeShopReceipt(p: Uint8Array): { code: number; priceKas: number; newOwned: Uint8Array } | null {
  try { return libDecodeReceipt(p); } catch { return null; }
}

// ------------------------------------------------------------------ transactions (the contract shapes)

export interface Outpoint { txid: string; index: number }
export const outpointKey = (o: Outpoint): string => `${o.txid}:${o.index}`;

export interface TxOutput {
  address: string;
  value: bigint;
  /** A covenant lineage this output continues (Shop `S`, a Locker `K`), else none. */
  covenant?: string;
}

export interface TxInput {
  outpoint: Outpoint;
  /** Hex signature + hash type byte (65 bytes), or none for keyless entries. */
  sig?: string;
}

export type TxKind = 'deposit' | 'record' | 'withdraw' | 'reclaim' | 'refundExpired' | 'pay' | 'shopOpen' | 'shopBuy' | 'lockerClose';

export interface ChainTx {
  kind: TxKind;
  inputs: TxInput[];
  outputs: TxOutput[];
  /** Hex. */
  payload: string;
}

export const SIGHASH_ALL = 0x01;
export const SIGHASH_ALL_ANYONECANPAY = 0x81;

function outputsBytes(tx: ChainTx): Uint8Array {
  return concat(...tx.outputs.map((o) => concat(utf8(o.address), utf8(`:${o.value}:${o.covenant ?? ''};`))));
}

/** The transaction id: every input's outpoint, every output, the payload (signatures are not part of it). */
export function txidOf(tx: ChainTx): string {
  return toHex(blake2b(concat(utf8(tx.kind), ...tx.inputs.map((i) => utf8(`${outpointKey(i.outpoint)};`)), outputsBytes(tx), utf8(tx.payload))));
}

/** What input `i` signs. SIGHASH_ALL covers every input; ANYONECANPAY only this one (so the Shop input can be swapped). */
export function sighashOf(tx: ChainTx, i: number, hashType: number): Uint8Array {
  const ins = hashType & 0x80 ? [tx.inputs[i]!] : tx.inputs;
  return blake2b(concat(Uint8Array.of(hashType), utf8(tx.kind), ...ins.map((x) => utf8(`${outpointKey(x.outpoint)};`)), utf8(`#${i};`), outputsBytes(tx), utf8(tx.payload)));
}

// ------------------------------------------------------------------ RaceDeposit address

export interface DepositParams {
  /** The tab's session key (x-only, hex). */
  sessionPk: string;
  /** The player's address key (x-only, hex): every refund goes to P2PK(ownerPk). */
  ownerPk: string;
  /** 16 random bytes (hex). */
  nonce: string;
  expiryDaa: number;
}

const networkOfPrefix = (prefix: string): string => (prefix === 'kaspa' ? 'mainnet' : 'testnet-10');

/** The deposit's P2SH address, from the RaceDeposit template binding (the library's, byte for byte the contract's). */
export function depositAddress(p: DepositParams, prefix: string): string {
  return libDepositAddress({ sessionKey: fromHex(p.sessionPk), ownerPk: fromHex(p.ownerPk), depositId: fromHex(p.nonce), expiryDaa: BigInt(p.expiryDaa) }, networkOfPrefix(prefix));
}

/** The P2PK address of an x-only key. */
export function p2pkAddress(xOnly: Uint8Array, prefix: string): string {
  return encodeAddress(prefix, 0, xOnly);
}
