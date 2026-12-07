/**
 * Chat on chain: every accepted chat line is a record transaction from the sender's
 * deposit, carrying a salted fingerprint of the text (never the text), a preset id or an emote id.
 *
 * - Each room gets a 16-byte salt (server memory only, given to the room's members in `RoomView.chainSalt`, gone
 *   with the room) and a line sequence number (u16, wraps).
 * - `stamp` gives an accepted line its `seq` and its dot ('pending' when the sender can record, else 'none') and
 *   remembers the exact payload the sender's chat transaction must carry; `take` hands that payload to the relay's
 *   check once (a line is recorded at most once). Expectations expire after two minutes.
 * - The line itself is broadcast at once as today; nothing waits for the chain. When its record lands, `landed` marks
 *   the room's copy of the line, so a player who joins or reloads later sees its dot filled (`chatHistory`).
 */
import { chatPayloadFor, randomBytes16, toHex } from '@kasseal/seal-race-net/chain';
import type { ChatLine } from '@kasseal/seal-race-net';

interface RoomChain {
  salt: Uint8Array;
  seq: number;
}

interface Expect {
  address: string;
  payload: Uint8Array;
  at: number;
  lineId: number;
}

const TTL_MS = 120_000;
/** Stamped lines remembered for `landed` (the room's history keeps the last few dozen). */
const LINES_KEPT = 400;

export class ChatChain {
  readonly #rooms = new Map<string, RoomChain>();
  readonly #expect = new Map<string, Expect>();
  readonly #lines = new Map<string, ChatLine>();
  readonly #clock: () => number;

  constructor(clock: () => number = Date.now) {
    this.#clock = clock;
  }

  #room(code: string): RoomChain {
    let r = this.#rooms.get(code);
    if (!r) {
      r = { salt: randomBytes16(), seq: 0 };
      this.#rooms.set(code, r);
    }
    return r;
  }

  /** The room's salt, hex (for `RoomView.chainSalt`). */
  saltHex(code: string): string {
    return toHex(this.#room(code).salt);
  }

  salt(code: string): Uint8Array {
    return this.#room(code).salt;
  }

  /** Stamp an accepted line from `address` (null: a guest, never recorded). */
  stamp(code: string, line: ChatLine, address: string | null, canRecord: boolean): void {
    const r = this.#room(code);
    r.seq = (r.seq + 1) & 0xffff;
    line.seq = r.seq;
    if (!address || !canRecord) {
      line.chain = 'none';
      return;
    }
    line.chain = 'pending';
    this.#lines.set(`${code}:${r.seq}`, line);
    if (this.#lines.size > LINES_KEPT) this.#lines.delete(this.#lines.keys().next().value!);
    const body: { text: string; q?: number; e?: number } = { text: line.text };
    if (line.q !== undefined) body.q = line.q;
    if (line.e !== undefined) body.e = line.e;
    this.#expect.set(`${code}:${r.seq}`, { address, payload: chatPayloadFor(r.salt, address, r.seq, body), at: this.#clock(), lineId: line.id });
  }

  /** The payload a chat record of line `seq` in room `code` by `address` must carry; consumed on success. */
  take(code: string, seq: number, address: string): { payload: Uint8Array; lineId: number } | null {
    const k = `${code}:${seq}`;
    const e = this.#expect.get(k);
    if (!e || e.address !== address || this.#clock() - e.at > TTL_MS) return null;
    this.#expect.delete(k);
    return { payload: e.payload, lineId: e.lineId };
  }

  /** Line `seq`'s record landed: the room's copy of the line shows it (for the history sent on a join or a reload). */
  landed(code: string, seq: number, txid: string): void {
    const line = this.#lines.get(`${code}:${seq}`);
    if (!line) return;
    line.chain = 'landed';
    line.tx = txid;
    this.#lines.delete(`${code}:${seq}`);
  }

  /** Put an expectation back (the relay refused for a reason the tab can fix by resending). */
  restore(code: string, seq: number, address: string, payload: Uint8Array, lineId: number): void {
    this.#expect.set(`${code}:${seq}`, { address, payload, lineId, at: this.#clock() });
  }

  /** A room merged into another: its lines keep their own room's expectations (merged rooms keep chatting in `to`). */
  close(code: string): void {
    this.#rooms.delete(code);
    for (const k of this.#expect.keys()) if (k.startsWith(`${code}:`)) this.#expect.delete(k);
    for (const k of this.#lines.keys()) if (k.startsWith(`${code}:`)) this.#lines.delete(k);
  }

  sweep(now: number = this.#clock()): void {
    for (const [k, e] of this.#expect) if (now - e.at > TTL_MS) this.#expect.delete(k);
  }

  get pending(): number {
    return this.#expect.size;
  }
}
