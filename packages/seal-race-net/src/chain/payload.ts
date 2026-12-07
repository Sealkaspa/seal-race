/**
 * The Seal Race payloads on Kaspa: one registry of `KG 01 <kind>` kinds and their codecs. A payload is covered by
 * every signature hash and the txid (KIP-24), so a record cannot be altered after signing. All integers big-endian
 * (as Kasseal's `KS 01` partner tag).
 *
 *   kind  name           layout after `4B 47 01 <kind>`                                       size     notes
 *   01    race-open      raceId(16) prev(32) body…                                                    (reserved)
 *   02    race-batch     raceId(16) prev(32) body…                                                    (reserved)
 *   03    race-result    raceId(16) prev(32) body…                                                    (reserved)
 *   04    race-pot       raceId(16) prev(32) body…                                                    (reserved)
 *   05    race-move      raceId(16) seat(1) seq(u16) tick(u16) action(1)            27 B
 *   08    moves          raceId(16) seat(1) k(u16) n(u8) n × (tick u16, action u8)  24+3n B  RaceDeposit.record
 *   09    shop-receipt   code(u16) priceKas(u16) newOwned(32)                       40 B     checked by the Shop
 *   0A    tip            raceId(16) toSeat(1)                                       21 B     tips
 *   0B    chat           roomTag(8) seq(u16) kind(u8) body                          16+ B
 *   0C    catalogue      version(u16)                                               6 B      Shop.setCatalogue
 *   0D    emotes         roomTag(8) n × (seq u16, emote u8)                         12+3n B  emotes on Kaspa
 *
 * Chat bodies: typed = blake2b-256(roomSalt(16) || address (UTF-8) || seq (u16) || text (UTF-8)), 32 B; preset = its
 * index in QUICK_PHRASES (1 B); emote = its index in EMOTES (1 B). Typed text is never put on chain.
 * roomTag = the first 8 bytes of blake2b-256(roomSalt).
 *
 * Emotes (0D): each emote the server relays in a room gets the room's next emote sequence number (u16, wraps; its own
 * counter, not the chat lines'); the record names it and the emote id (emotes.ts EMOTE_IDS). One emote is 15 bytes;
 * a burst the coin cannot keep up with goes out merged, up to EMOTES_PER_RECORD_MAX in one record. n comes from the
 * length; the seqs in one record are distinct.
 */
import { blake2b, bytesEqual, concat, fromHex, toHex } from '@kasseal/codec';
import { isEmoteId } from '../emotes.ts';

export const KG_MAGIC = Uint8Array.of(0x4b, 0x47);
export const KG_VERSION = 0x01;

/** The payload kind registry. Kinds are fixed forever and never reused. */
export const PAYLOAD_KINDS = Object.freeze({
  raceOpen: 0x01,
  raceBatch: 0x02,
  raceResult: 0x03,
  racePot: 0x04,
  raceMove: 0x05,
  moves: 0x08,
  shopReceipt: 0x09,
  tip: 0x0a,
  chat: 0x0b,
  catalogue: 0x0c,
  emotes: 0x0d,
} as const);
export type PayloadKindName = keyof typeof PAYLOAD_KINDS;

/** Registry rows (for docs, explorers and tests). */
export const PAYLOAD_REGISTRY: readonly { kind: number; name: PayloadKindName; use: string }[] = [
  { kind: 0x01, name: 'raceOpen', use: 'race anchor: open (reserved)' },
  { kind: 0x02, name: 'raceBatch', use: 'race anchor: batch (reserved)' },
  { kind: 0x03, name: 'raceResult', use: 'race anchor: result (reserved)' },
  { kind: 0x04, name: 'racePot', use: 'race anchor: pot (reserved)' },
  { kind: 0x05, name: 'raceMove', use: 'race anchor: one move (MoveCoin design, kept for the record)' },
  { kind: 0x08, name: 'moves', use: 'Race on Kaspa move batch (RaceDeposit.record)' },
  { kind: 0x09, name: 'shopReceipt', use: 'shop purchase receipt (Shop.buy / Shop.open)' },
  { kind: 0x0a, name: 'tip', use: 'tip, wallet to wallet' },
  { kind: 0x0b, name: 'chat', use: 'lobby chat line, salted fingerprint (RaceDeposit.record)' },
  { kind: 0x0c, name: 'catalogue', use: 'shop catalogue change (Shop.setCatalogue)' },
  { kind: 0x0d, name: 'emotes', use: 'emote picker emotes, one or a merged burst (RaceDeposit.record)' },
];

/** A payload this codec refuses. */
export class PayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadError';
  }
}
const bad = (m: string): never => {
  throw new PayloadError(m);
};

function u16(n: number, what: string): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) bad(`${what} ${n} is not a u16`);
  return Uint8Array.of(n >> 8, n & 0xff);
}
function u8(n: number, what: string): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > 0xff) bad(`${what} ${n} is not a u8`);
  return Uint8Array.of(n);
}
const rd16 = (b: Uint8Array, o: number): number => (b[o]! << 8) | b[o + 1]!;
function fixed(b: Uint8Array, n: number, what: string): Uint8Array {
  if (b.length !== n) bad(`${what} is ${b.length} bytes, not ${n}`);
  return b;
}

/** `KG 01 <kind>`. */
export function payloadHeader(kind: number): Uint8Array {
  return concat(KG_MAGIC, Uint8Array.of(KG_VERSION, kind));
}

/** The kind of a `KG 01` payload, or undefined when it is not one. */
export function payloadKind(p: Uint8Array): number | undefined {
  if (p.length < 4 || p[0] !== 0x4b || p[1] !== 0x47 || p[2] !== KG_VERSION) return undefined;
  return p[3];
}

function body(p: Uint8Array, kind: number): Uint8Array {
  if (payloadKind(p) !== kind) bad(`not a KG 01 ${kind.toString(16).padStart(2, '0')} payload`);
  return p.subarray(4);
}

// ---------------------------------------------------------------- 08 moves

/** One recorded press: the tick it was tagged for and the wire action code (`ACTION_CODES`). */
export interface RecordedMove {
  readonly tick: number;
  readonly action: number;
}

export interface MovesPayload {
  /** The race's chain id: 16 random bytes the server gives with `raceLoad` (`RaceInfo.chainRace`). */
  readonly raceId: Uint8Array;
  readonly seat: number;
  /** Batch index in this race (jumps after a merged catch-up). */
  readonly k: number;
  readonly moves: readonly RecordedMove[];
}

/** At most this many moves in one batch: 24 + 3 × 77 = 255 bytes. */
export const MOVES_PER_BATCH_MAX = 77;
export const MOVES_HEADER_LEN = 24;

export function encodeMoves(m: MovesPayload): Uint8Array {
  fixed(m.raceId, 16, 'raceId');
  if (m.moves.length === 0) bad('a batch records at least one move');
  if (m.moves.length > MOVES_PER_BATCH_MAX) bad(`${m.moves.length} moves, at most ${MOVES_PER_BATCH_MAX}`);
  const parts: Uint8Array[] = [payloadHeader(PAYLOAD_KINDS.moves), m.raceId, u8(m.seat, 'seat'), u16(m.k, 'k'), u8(m.moves.length, 'n')];
  for (const mv of m.moves) parts.push(u16(mv.tick, 'tick'), u8(mv.action, 'action'));
  return concat(...parts);
}

export function decodeMoves(p: Uint8Array): MovesPayload {
  const b = body(p, PAYLOAD_KINDS.moves);
  if (b.length < 20) bad('moves payload too short');
  const n = b[19]!;
  if (n === 0 || n > MOVES_PER_BATCH_MAX) bad(`moves count ${n}`);
  if (b.length !== 20 + 3 * n) bad(`moves payload is ${p.length} bytes, expected ${MOVES_HEADER_LEN + 3 * n}`);
  const moves: RecordedMove[] = [];
  for (let i = 0; i < n; i++) moves.push({ tick: rd16(b, 20 + 3 * i), action: b[22 + 3 * i]! });
  return { raceId: b.slice(0, 16), seat: b[16]!, k: rd16(b, 17), moves };
}

// ---------------------------------------------------------------- 0B chat

export const CHAT_KIND = Object.freeze({ typed: 0, preset: 1, emote: 2 } as const);
export type ChatPayloadKind = keyof typeof CHAT_KIND;

export interface ChatPayload {
  /** First 8 bytes of blake2b-256(roomSalt). */
  readonly roomTag: Uint8Array;
  /** The line's room sequence number (`ChatLine.seq`). */
  readonly seq: number;
  readonly kind: ChatPayloadKind;
  /** typed: the 32-byte fingerprint; preset / emote: the 1-byte id. */
  readonly body: Uint8Array;
}

export const ROOM_SALT_LEN = 16;

export function roomTag(roomSalt: Uint8Array): Uint8Array {
  fixed(roomSalt, ROOM_SALT_LEN, 'roomSalt');
  return blake2b(roomSalt, { outLen: 32 }).slice(0, 8);
}

/** The salted fingerprint of a typed line: blake2b-256(roomSalt || address || seq || text). */
export function chatFingerprint(roomSalt: Uint8Array, address: string, seq: number, text: string): Uint8Array {
  fixed(roomSalt, ROOM_SALT_LEN, 'roomSalt');
  const enc = new TextEncoder();
  return blake2b(concat(roomSalt, enc.encode(address), u16(seq, 'seq'), enc.encode(text)), { outLen: 32 });
}

export function encodeChat(c: ChatPayload): Uint8Array {
  fixed(c.roomTag, 8, 'roomTag');
  const want = c.kind === 'typed' ? 32 : 1;
  fixed(c.body, want, `${c.kind} body`);
  return concat(payloadHeader(PAYLOAD_KINDS.chat), c.roomTag, u16(c.seq, 'seq'), Uint8Array.of(CHAT_KIND[c.kind]), c.body);
}

export function decodeChat(p: Uint8Array): ChatPayload {
  const b = body(p, PAYLOAD_KINDS.chat);
  if (b.length < 12) bad('chat payload too short');
  const k = b[10]!;
  const kind: ChatPayloadKind | undefined = k === 0 ? 'typed' : k === 1 ? 'preset' : k === 2 ? 'emote' : undefined;
  if (kind === undefined) bad(`chat kind ${k}`);
  const rest = b.subarray(11);
  if (rest.length !== (kind === 'typed' ? 32 : 1)) bad(`chat ${kind} body is ${rest.length} bytes`);
  return { roomTag: b.slice(0, 8), seq: rd16(b, 8), kind: kind!, body: rest.slice() };
}

/** The chat payload of a line as the server accepted it (`ChatLine`): typed text, a preset `q` or an emote `e`. */
export function chatPayloadFor(roomSalt: Uint8Array, address: string, seq: number, line: { text: string; q?: number; e?: number }): Uint8Array {
  const tag = roomTag(roomSalt);
  if (line.q !== undefined) return encodeChat({ roomTag: tag, seq, kind: 'preset', body: u8(line.q, 'preset') });
  if (line.e !== undefined) return encodeChat({ roomTag: tag, seq, kind: 'emote', body: u8(line.e, 'emote') });
  return encodeChat({ roomTag: tag, seq, kind: 'typed', body: chatFingerprint(roomSalt, address, seq, line.text) });
}

// ---------------------------------------------------------------- 0D emotes

/** One recorded emote: the room's emote sequence number the server gave it and the emote id. */
export interface RecordedEmote {
  readonly seq: number;
  readonly emote: number;
}

export interface EmotesPayload {
  /** First 8 bytes of blake2b-256(roomSalt) (the chat lines' room tag). */
  readonly roomTag: Uint8Array;
  readonly emotes: readonly RecordedEmote[];
}

/** At most this many emotes in one record (a merged burst): 12 + 3 × 16 = 60 bytes. */
export const EMOTES_PER_RECORD_MAX = 16;
function emotesOk(list: readonly RecordedEmote[]): void {
  if (list.length === 0) bad('an emote record carries at least one emote');
  if (list.length > EMOTES_PER_RECORD_MAX) bad(`${list.length} emotes, at most ${EMOTES_PER_RECORD_MAX}`);
  const seen = new Set<number>();
  for (const e of list) {
    if (seen.has(e.seq)) bad(`emote seq ${e.seq} twice`);
    seen.add(e.seq);
    if (!isEmoteId(e.emote)) bad(`emote id ${e.emote}`); // emotes.ts EMOTE_IDS: Heart, Fish Snack, Coin Flip
  }
}

export function encodeEmotes(p: EmotesPayload): Uint8Array {
  fixed(p.roomTag, 8, 'roomTag');
  emotesOk(p.emotes);
  const parts: Uint8Array[] = [payloadHeader(PAYLOAD_KINDS.emotes), p.roomTag];
  for (const e of p.emotes) parts.push(u16(e.seq, 'seq'), u8(e.emote, 'emote'));
  return concat(...parts);
}

export function decodeEmotes(p: Uint8Array): EmotesPayload {
  const b = body(p, PAYLOAD_KINDS.emotes);
  if (b.length < 11 || (b.length - 8) % 3 !== 0) bad(`an emote record is 12 + 3n bytes, not ${p.length}`);
  const emotes: RecordedEmote[] = [];
  for (let o = 8; o < b.length; o += 3) emotes.push({ seq: rd16(b, o), emote: b[o + 2]! });
  emotesOk(emotes);
  return { roomTag: b.slice(0, 8), emotes };
}

/** The emote record a player's emotes `list` in the room with salt `roomSalt` must carry. */
export function emotesPayloadFor(roomSalt: Uint8Array, list: readonly RecordedEmote[]): Uint8Array {
  return encodeEmotes({ roomTag: roomTag(roomSalt), emotes: list });
}

// ---------------------------------------------------------------- 09 shop receipt, 0C catalogue

/** A bundle's code in a receipt: `0x8000 | bundle index`. */
export const BUNDLE_CODE_FLAG = 0x8000;
export interface ShopReceipt {
  /** Item slot 1..31, or BUNDLE_CODE_FLAG | bundle index. */
  readonly code: number;
  /** The price paid, whole KAS. */
  readonly priceKas: number;
  /** The Locker's owned flags after the purchase (32 bytes, 0/1 per slot). */
  readonly newOwned: Uint8Array;
}
export const SHOP_RECEIPT_LEN = 40;

export function encodeShopReceipt(r: ShopReceipt): Uint8Array {
  fixed(r.newOwned, 32, 'newOwned');
  for (const f of r.newOwned) if (f > 1) bad('owned flags are 0 or 1');
  const isBundle = (r.code & BUNDLE_CODE_FLAG) !== 0;
  if (!isBundle && (r.code < 1 || r.code > 31)) bad(`item code ${r.code}`);
  return concat(payloadHeader(PAYLOAD_KINDS.shopReceipt), u16(r.code, 'code'), u16(r.priceKas, 'priceKas'), r.newOwned);
}

export function decodeShopReceipt(p: Uint8Array): ShopReceipt {
  const b = body(p, PAYLOAD_KINDS.shopReceipt);
  if (p.length !== SHOP_RECEIPT_LEN) bad(`a receipt is ${SHOP_RECEIPT_LEN} bytes, not ${p.length}`);
  const newOwned = b.slice(4, 36);
  for (const f of newOwned) if (f > 1) bad('owned flags are 0 or 1');
  return { code: rd16(b, 0), priceKas: rd16(b, 2), newOwned };
}

export function encodeCatalogue(version: number): Uint8Array {
  return concat(payloadHeader(PAYLOAD_KINDS.catalogue), u16(version, 'version'));
}
export function decodeCatalogue(p: Uint8Array): { version: number } {
  const b = body(p, PAYLOAD_KINDS.catalogue);
  if (b.length !== 2) bad('a catalogue record is 6 bytes');
  return { version: rd16(b, 0) };
}

// ---------------------------------------------------------------- 0A tip, 05 move, 01-04 anchors

export function encodeTip(raceId: Uint8Array, toSeat: number): Uint8Array {
  return concat(payloadHeader(PAYLOAD_KINDS.tip), fixed(raceId, 16, 'raceId'), u8(toSeat, 'toSeat'));
}
export function decodeTip(p: Uint8Array): { raceId: Uint8Array; toSeat: number } {
  const b = body(p, PAYLOAD_KINDS.tip);
  if (b.length !== 17) bad('a tip payload is 21 bytes');
  return { raceId: b.slice(0, 16), toSeat: b[16]! };
}

export interface RaceMove {
  readonly raceId: Uint8Array;
  readonly seat: number;
  readonly seq: number;
  readonly tick: number;
  readonly action: number;
}
export function encodeRaceMove(m: RaceMove): Uint8Array {
  return concat(payloadHeader(PAYLOAD_KINDS.raceMove), fixed(m.raceId, 16, 'raceId'), u8(m.seat, 'seat'), u16(m.seq, 'seq'), u16(m.tick, 'tick'), u8(m.action, 'action'));
}
export function decodeRaceMove(p: Uint8Array): RaceMove {
  const b = body(p, PAYLOAD_KINDS.raceMove);
  if (b.length !== 23) bad('a move payload is 27 bytes');
  return { raceId: b.slice(0, 16), seat: b[16]!, seq: rd16(b, 17), tick: rd16(b, 19), action: b[21]! };
}

/** The common head of the reserved race anchors (01..04): raceId and the hash of the race's previous anchor. */
export interface RaceAnchor {
  readonly kind: 1 | 2 | 3 | 4;
  readonly raceId: Uint8Array;
  readonly prev: Uint8Array;
  /** The kind's own fields, undecoded (the anchors are not built). */
  readonly rest: Uint8Array;
}
export function encodeRaceAnchor(a: RaceAnchor): Uint8Array {
  return concat(payloadHeader(a.kind), fixed(a.raceId, 16, 'raceId'), fixed(a.prev, 32, 'prev'), a.rest);
}
export function decodeRaceAnchor(p: Uint8Array): RaceAnchor {
  const k = payloadKind(p);
  if (k === undefined || k < 1 || k > 4) bad('not a race anchor');
  if (p.length < 52) bad('anchor payload too short');
  return { kind: k as 1 | 2 | 3 | 4, raceId: p.slice(4, 20), prev: p.slice(20, 52), rest: p.slice(52) };
}

// ---------------------------------------------------------------- any

export type DecodedPayload =
  | { kind: 'moves'; value: MovesPayload }
  | { kind: 'chat'; value: ChatPayload }
  | { kind: 'emotes'; value: EmotesPayload }
  | { kind: 'shopReceipt'; value: ShopReceipt }
  | { kind: 'catalogue'; value: { version: number } }
  | { kind: 'tip'; value: { raceId: Uint8Array; toSeat: number } }
  | { kind: 'raceMove'; value: RaceMove }
  | { kind: 'raceAnchor'; value: RaceAnchor };

/** Decode any registered payload; undefined for a payload that is not `KG 01` or is malformed. */
export function decodePayload(p: Uint8Array): DecodedPayload | undefined {
  try {
    switch (payloadKind(p)) {
      case 0x08: return { kind: 'moves', value: decodeMoves(p) };
      case 0x0b: return { kind: 'chat', value: decodeChat(p) };
      case 0x0d: return { kind: 'emotes', value: decodeEmotes(p) };
      case 0x09: return { kind: 'shopReceipt', value: decodeShopReceipt(p) };
      case 0x0c: return { kind: 'catalogue', value: decodeCatalogue(p) };
      case 0x0a: return { kind: 'tip', value: decodeTip(p) };
      case 0x05: return { kind: 'raceMove', value: decodeRaceMove(p) };
      case 0x01: case 0x02: case 0x03: case 0x04: return { kind: 'raceAnchor', value: decodeRaceAnchor(p) };
      default: return undefined;
    }
  } catch (e) {
    if (e instanceof PayloadError) return undefined;
    throw e;
  }
}

/** Hex helpers re-exported for callers of the wire forms. */
export { bytesEqual, fromHex, toHex };
