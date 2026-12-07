/**
 * The relay's checks: the server relays only transactions that spend this signed-in
 * player's registered deposit and are well formed, so it is never an open relay.
 *
 *   batch   one input = the deposit's head or last accepted coin; one output = the same script; a `KG 01 08` payload
 *           naming this race's chain id and this player's seat, 1..77 moves, every tick inside the race; the fee
 *           within the contract's cap (every-move mode: one move per record, the same rules)
 *   chat    the same coin rules; a `KG 01 0B` payload byte-equal to the line the server accepted from this player
 *   emote   the same coin rules; a `KG 01 0D` payload with this room's tag, every emote in it one this player sent
 *           here (its seq and emote id as the server relayed it) and not yet recorded
 *   refund  a `withdraw` of the deposit to its owner
 *
 * The contract's own rules come from `checkDepositSpend` (shared with the tab). The lane: records must carry the
 * configured lane (or none when the lane switch is off); everything else is native.
 */
import { DepositRefused, bytesEqual, checkDepositSpend, decodeEmotes, decodeMoves, PayloadError } from '@kasseal/seal-race-net/chain';
import type { ChainTx, DepositCoin, RecordedEmote } from '@kasseal/seal-race-net/chain';
import type { Action } from '@kasseal/seal-race-sim';
import { actionCode } from '@kasseal/seal-race-net';
import type { ChainRefusal } from '@kasseal/seal-race-net';

/** The race's last tick: the sim's 180 s hard cap at 60 ticks/s plus the 3 s countdown (`replay.ts` MAX_RACE_TICKS). */

/** The action codes a player's move record may carry (protocol ACTION_CODES): the presses and the hop release. */
const PLAYER_ACTIONS: ReadonlySet<number> = new Set(['left', 'right', 'boost', 'dive', 'hop', 'train-on', 'train-off', 'throw', 'hop-release'].map((a) => actionCode(a as Action)));

export const MAX_RACE_TICK = 10_980;

export type CheckResult = { ok: true; fee: bigint; moves: number; coin: DepositCoin } | { ok: false; reason: ChainRefusal; detail: string };

const no = (reason: ChainRefusal, detail: string): CheckResult => ({ ok: false, reason, detail });

/** Which of the deposit's known coins input 0 spends (head first), or undefined. */
function coinSpent(tx: ChainTx, coins: readonly (DepositCoin | null)[]): DepositCoin | undefined {
  const o = tx.inputs[0]?.outpoint;
  if (!o) return undefined;
  return coins.find((c): c is DepositCoin => c !== null && c.outpoint.txid === o.txid && c.outpoint.index === o.index);
}

function contract(kind: 'record' | 'withdraw', tx: ChainTx, coin: DepositCoin): CheckResult {
  try {
    return { ok: true, fee: checkDepositSpend(kind, tx, coin), moves: 0, coin };
  } catch (e) {
    if (e instanceof DepositRefused) return no(e.rule === 'lane' ? 'bad-shape' : 'bad-shape', e.message);
    throw e;
  }
}

function laneOk(tx: ChainTx, lane: string): boolean {
  const want = lane === '' ? undefined : lane;
  const has = tx.subnetworkId === '0'.repeat(40) ? undefined : tx.subnetworkId;
  return has === want;
}

export interface BatchContext {
  coins: readonly (DepositCoin | null)[];
  /** The race's 16-byte chain id. */
  raceId: Uint8Array;
  seat: number;
  /** The lane records carry ('' = native). */
  lane: string;
  /** Ticks after this are refused (the race's current tick plus a margin, at most MAX_RACE_TICK). */
  maxTick: number;
}

export function checkBatch(tx: ChainTx, ctx: BatchContext): CheckResult {
  const coin = coinSpent(tx, ctx.coins);
  if (!coin) return no('not-your-coin', 'input 0 is not this player\'s deposit coin');
  if (!laneOk(tx, ctx.lane)) return no('bad-shape', 'wrong lane');
  const c = contract('record', tx, coin);
  if (!c.ok) return c;
  let m;
  try {
    m = decodeMoves(tx.payload);
  } catch (e) {
    if (e instanceof PayloadError) return no('bad-payload', e.message);
    throw e;
  }
  if (!bytesEqual(m.raceId, ctx.raceId)) return no('wrong-race', 'the payload names another race');
  if (m.seat !== ctx.seat) return no('wrong-race', 'the payload names another seat');
  let last = -1;
  for (const mv of m.moves) {
    if (mv.tick > Math.min(ctx.maxTick, MAX_RACE_TICK)) return no('bad-payload', `tick ${mv.tick} is not inside the race`);
    if (mv.tick < last) return no('bad-payload', 'ticks go backwards');
    // a player's own inputs: the presses 0–7 and 'hop-release' (10, the end of a held hop); 8 and 9 are the server's
    // orphan outcomes, never a player's (a testnet run: every Space release was refused as 'not a press')
    if (!PLAYER_ACTIONS.has(mv.action)) return no('bad-payload', `action ${mv.action} is not a player's input`);
    last = mv.tick;
  }
  return { ok: true, fee: c.fee, moves: m.moves.length, coin };
}

export interface ChatContext {
  coins: readonly (DepositCoin | null)[];
  /** The payload the accepted line must carry (`chatPayloadFor` over the server's own copy of the line). */
  expected: Uint8Array;
  lane: string;
}

export function checkChat(tx: ChainTx, ctx: ChatContext): CheckResult {
  const coin = coinSpent(tx, ctx.coins);
  if (!coin) return no('not-your-coin', 'input 0 is not this player\'s deposit coin');
  if (!laneOk(tx, ctx.lane)) return no('bad-shape', 'wrong lane');
  const c = contract('record', tx, coin);
  if (!c.ok) return c;
  if (!bytesEqual(tx.payload, ctx.expected)) return no('wrong-line', 'the payload is not the accepted line');
  return { ok: true, fee: c.fee, moves: 0, coin };
}

export interface EmoteContext {
  coins: readonly (DepositCoin | null)[];
  /** The room's tag (`roomTag(salt)`). */
  roomTag: Uint8Array;
  /** Are these emotes this player's, in this room, as relayed, and not yet recorded? (`EmoteChain.match`) */
  mine: (list: readonly RecordedEmote[]) => boolean;
  lane: string;
}

export type EmoteCheck = { ok: true; fee: bigint; coin: DepositCoin; emotes: readonly RecordedEmote[] } | { ok: false; reason: ChainRefusal; detail: string };

export function checkEmote(tx: ChainTx, ctx: EmoteContext): EmoteCheck {
  const coin = coinSpent(tx, ctx.coins);
  if (!coin) return { ok: false, reason: 'not-your-coin', detail: 'input 0 is not this player\'s deposit coin' };
  if (!laneOk(tx, ctx.lane)) return { ok: false, reason: 'bad-shape', detail: 'wrong lane' };
  const c = contract('record', tx, coin);
  if (!c.ok) return c;
  let list: readonly RecordedEmote[];
  try {
    const p = decodeEmotes(tx.payload);
    if (!bytesEqual(p.roomTag, ctx.roomTag)) return { ok: false, reason: 'wrong-emote', detail: 'the payload names another room' };
    list = p.emotes;
  } catch (e) {
    if (e instanceof PayloadError) return { ok: false, reason: 'bad-payload', detail: e.message };
    throw e;
  }
  if (!ctx.mine(list)) return { ok: false, reason: 'wrong-emote', detail: 'not emotes this player sent here, or already recorded' };
  return { ok: true, fee: c.fee, coin, emotes: list };
}

export function checkRefund(tx: ChainTx, coins: readonly (DepositCoin | null)[]): CheckResult {
  const coin = coinSpent(tx, coins);
  if (!coin) return no('not-your-coin', 'input 0 is not this player\'s deposit coin');
  if (tx.subnetworkId !== undefined && tx.subnetworkId !== '0'.repeat(40)) return no('bad-shape', 'a withdraw is native');
  return contract('withdraw', tx, coin);
}
