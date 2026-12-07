/**
 * Emotes on chain: with chat on chain, every emote the
 * server relays from a player who can record is also a record transaction from that player's deposit (`KG 01 0D`),
 * carrying the room's tag (the chat salt's), the emote's room sequence number and the emote id. Model: the chat
 * lines' `ChatChain`.
 *
 * - Each room counts its emotes (u16, wraps; its own counter, apart from the chat lines'). `stamp` gives a relayed
 *   emote its `seq` and, when the sender can record, remembers which emote that seq is and who sent it. The emote goes
 *   out at once as today; nothing waits for the chain.
 * - The sender's record may carry one emote or a merged burst (up to EMOTES_PER_RECORD_MAX: the coin cannot keep up).
 *   `match` tells the check what each seq must be; `take` consumes them once the record is relayed, so an emote is
 *   recorded at most once. Expectations expire after two minutes.
 * - A player without a deposit (or Race on Kaspa off) emotes as before: the emote is relayed, nothing is expected.
 */
import { EMOTES_PER_RECORD_MAX } from '@kasseal/seal-race-net/chain';
import type { RecordedEmote } from '@kasseal/seal-race-net/chain';

interface Expect {
  address: string;
  emote: number;
  at: number;
}

const TTL_MS = 120_000;
/** Expectations kept over every room (the flood guard keeps each player near 3 a second). */
const KEPT_MAX = 4_000;

export class EmoteChain {
  readonly #seq = new Map<string, number>();
  readonly #expect = new Map<string, Expect>();
  readonly #clock: () => number;

  constructor(clock: () => number = Date.now) {
    this.#clock = clock;
  }

  /** An emote the server relays in room `code` from `address` (null: a guest): its seq, and whether a record is expected. */
  stamp(code: string, address: string | null, emote: number, canRecord: boolean): { seq: number; pending: boolean } {
    const seq = ((this.#seq.get(code) ?? 0) + 1) & 0xffff;
    this.#seq.set(code, seq);
    if (!address || !canRecord) return { seq, pending: false };
    this.#expect.set(`${code}:${seq}`, { address, emote, at: this.#clock() });
    if (this.#expect.size > KEPT_MAX) this.#expect.delete(this.#expect.keys().next().value!);
    return { seq, pending: true };
  }

  /** Does `list` name emotes `address` sent in room `code`, each with its own emote id, still waiting for a record? */
  match(code: string, address: string, list: readonly RecordedEmote[]): boolean {
    if (list.length === 0 || list.length > EMOTES_PER_RECORD_MAX) return false;
    const now = this.#clock();
    return list.every((e) => {
      const x = this.#expect.get(`${code}:${e.seq}`);
      return !!x && x.address === address && x.emote === e.emote && now - x.at <= TTL_MS;
    });
  }

  /** The record of `list` was relayed: those emotes are recorded (never again). */
  take(code: string, list: readonly RecordedEmote[]): void {
    for (const e of list) this.#expect.delete(`${code}:${e.seq}`);
  }

  /** Put them back (the relay lost the record before the node took it, or its queue was full: the tab sends again). */
  restore(code: string, address: string, list: readonly RecordedEmote[]): void {
    const at = this.#clock();
    for (const e of list) this.#expect.set(`${code}:${e.seq}`, { address, emote: e.emote, at });
  }

  close(code: string): void {
    this.#seq.delete(code);
    for (const k of this.#expect.keys()) if (k.startsWith(`${code}:`)) this.#expect.delete(k);
  }

  sweep(now: number = this.#clock()): void {
    for (const [k, e] of this.#expect) if (now - e.at > TTL_MS) this.#expect.delete(k);
  }

  get pending(): number {
    return this.#expect.size;
  }
}
