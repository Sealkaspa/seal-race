/**
 * The only Race-on-Kaspa code in the game's first bundle: empty hooks the net layer and the lobby call. They stay
 * null (and cost nothing) unless a switch is on and `ChainUi.tsx` has loaded and filled them, so with the switches
 * off the race, the lobby and the chat run exactly as before.
 */
import type { ChatLine, RaceChainWire, ServerMsg, WireInput } from '@kasseal/seal-race-net';

/**
 * What the lobby was about to do when the deposit card (or the sign-in) took over; it carries on after the deposit.
 * 'room': Start race / Ready / Start now in a room (the player presses it again).
 */
export type PlayIntent = { kind: 'quick' } | { kind: 'create' } | { kind: 'join'; code: string; name?: string } | { kind: 'chat' } | { kind: 'room' };

export interface ChainHooks {
  /** The player's own presses, as sent to the server (never blocks: they are copied into the batcher). */
  inputs(raceId: number, inputs: readonly WireInput[]): void;
  /** `chain`: the server's `RaceInfo.chain` (the race's chain id, the room's rung; absent = the server records nothing). */
  raceLoad(raceId: number, seat: number, room: string | null, chain?: RaceChainWire): void;
  /** The race's GO moment, local clock. */
  raceStart(raceId: number, goAtMs: number): void;
  raceEnd(raceId: number): void;
  /** A chat line arrived from the server (`mine`: you sent it). */
  chatLine(line: ChatLine, mine: boolean, room: string | null): void;
  /**
   * An emote the server relayed (the Heart too): `seq` = the room's emote seq when the server puts emotes on chain,
   * `pending` = its sender records it, `mine` = you sent it (your tab then sends the record). Never delays the emote.
   */
  emote?(from: string, e: number, seq: number | undefined, pending: boolean, mine: boolean, room: string | null): void;
  /** The room's last lines (joining, a resume, a reload): their dots as the server knows them. */
  chatHistory?(lines: readonly ChatLine[], room: string | null): void;
  /** Before Quick Race / Create room / Join: true when the deposit card (or sign-in) took over. */
  beforePlay(intent: PlayIntent): boolean;
  /** Chat is read-only without a deposit: true when a line may be sent. */
  chatAllowed(): boolean;
  /** The server's chain messages (`chainAck`, `chainLanded`, `chainCadence`, `deposit`, `sitOut`). */
  serverMsg?(m: ServerMsg): void;
  /** Protocol version to send (3 when the server runs Race on Kaspa), and whether to send `auth` before entering. */
  protocol?(): { v: number; authFirst: boolean };
}

export let chainHooks: ChainHooks | null = null;

export function setChainHooks(h: ChainHooks | null): void {
  chainHooks = h;
}

/** Hand the player's presses to the batcher (a resend after a reconnect carries the same seq: it is skipped). */
export function feedInputs(raceId: number, inputs: readonly WireInput[]): void {
  if (chainHooks && inputs.length) chainHooks.inputs(raceId, inputs);
}
