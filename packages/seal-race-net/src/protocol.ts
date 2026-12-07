/**
 * Seal Race wire protocol v2 (docs/NET_PROTOCOL.md). v2 adds public
 * matchmaking ("Quick Race"): queue, cancel, vote, startNow; RoomView.kind/pub.
 * JSON text frames, one message per frame, `t` = the message type. Integers only.
 */
import { SEATS } from '@kasseal/seal-race-sim';
import type { Action, TrackId } from '@kasseal/seal-race-sim';
import type { RaceSnapshot } from '@kasseal/seal-race-sim';
import type { Loadout } from './loadout.ts';
import type { ChatLine, ChatMode, ChatRefusal } from './chat.ts'; // CHAT
import type { ChainRefusal, ChainResultWire, ChainTxKind, DepositWire, RaceChainWire } from './chainWire.ts'; // CHAIN (v3)
import type { ChainTxWire } from './chain/tx.ts'; // CHAIN (v3)

export const PROTOCOL_VERSION = 2;
/**
 * CHAIN: protocol versions a server accepts. v3 (`PROTOCOL_VERSION_CHAIN`, chainWire.ts) adds Race on Kaspa: the
 * chain messages below and, when the server requires a wallet, sign-in before queue / create / join. A server
 * with its chain switches off accepts v2 and v3 alike (the v3 additions are optional fields and new messages); with
 * SEAL_RACE_WALLET_REQUIRED=1 only v3 (older pages get the update prompt).
 */
export function acceptedVersions(walletRequired: boolean): readonly number[] {
  return walletRequired ? [3] : [2, 3];
}
export const WS_PATH = '/ws';
export const DEFAULT_PORT = 5288;
/** People per room = seats per race (the sim's SEATS, 10). */
export const MAX_PLAYERS = SEATS;
/** Largest client frame the server reads, bytes. */
export const MAX_CLIENT_FRAME = 4096;

/**
 * Ticks between the tick being DRAWN when a key is pressed and the tick the
 * action is tagged for. 1 (was 2 counted from the prediction, which was itself
 * drawn a tick late). The client runs ahead of the server by
 * one-way latency + 1 tick, and a late input is applied at the server's next
 * tick, never dropped.
 */
export const INPUT_DELAY_TICKS = 1;
/**
 * `frames` go out at once when they carry an input or a hash; otherwise at most
 * every this many ticks (50 ms) as a heartbeat, since an advancing `upTo` is all
 * an empty frame says.
 */
export const FRAME_HEARTBEAT_TICKS = 3;
/** The server sends hashState every this many ticks. */
export const HASH_EVERY = 30;
/** Inputs tagged further ahead of the server than this are dropped. */
export const MAX_INPUT_AHEAD = 90;
/** At most this many actions per player per tick. */
export const MAX_ACTIONS_PER_TICK = 4;
/** And at most this many per second. */
export const MAX_ACTIONS_PER_SEC = 30;
/** Prediction never runs further than this past the confirmed state. */
export const MAX_PREDICT_TICKS = 30;
/** Room code alphabet: no 0/O/1/I/L. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 10;
export const TRACK_IDS: readonly TrackId[] = ['glacier-run', 'ice-canyon'];

/**
 * Actions as integers on the wire (index = code). 'throw' (7) added by SIM for the interaction pack; 'flop'
 * (4) became 'hop' and 'flop-bad' (8) was retired (Space is Hop, no Lucky Flop). 'orphan-left' (8)
 * and 'orphan-right' (9): the retired third track's orphan pick, made by the server from its per-race secret; like the
 * old 'flop-bad', codes 8 and 9 were server outcomes. 'hop-release' (10): Space let go. Codes 8-10 were
 * retired with the third track; actionOf answers undefined for them, so they are dropped.
 */
export const ACTION_CODES: readonly Action[] = ['left', 'right', 'boost', 'dive', 'hop', 'train-on', 'train-off', 'throw'];
export function actionCode(a: Action): number {
  return ACTION_CODES.indexOf(a);
}
export function actionOf(code: number): Action | undefined {
  return Number.isInteger(code) ? ACTION_CODES[code] : undefined;
}

/** Normalise a typed or linked room code; null when it cannot be one. */
export function normalizeRoomCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const c = raw.trim().toUpperCase();
  if (c.length !== CODE_LENGTH) return null;
  for (const ch of c) if (!CODE_ALPHABET.includes(ch)) return null;
  return c;
}

export type ErrorCode =
  | 'version'
  | 'bad-request'
  | 'rate-limited'
  | 'room-not-found'
  | 'room-closed'
  | 'room-expired'
  | 'room-full'
  | 'race-in-progress'
  | 'bad-name'
  | 'name-taken'
  | 'bad-loadout'
  | 'not-host'
  | 'not-ready'
  | 'not-in-room'
  | 'resume-failed'
  | 'server-full'
  /** This page runs a different sim/rules build than the server (fingerprint mismatch): reload. */
  | 'outdated'
  /** Quick Race refused for a while: left 3 public races just before their start within 10 min (msg = seconds left). */
  | 'queue-cooldown'
  /** CHAIN (v3): this server requires a signed-in wallet (`auth`) before queue / create / join. */
  | 'signin-required'
  /** vote / startNow outside a public room. */
  | 'not-public';

export type RoomState = 'lobby' | 'loading' | 'racing';
/** 'merged': a public room whose players moved into another one between races (only in tombstones and metrics). */
export type CloseReason = 'expired' | 'empty' | 'shutdown' | 'merged';
export type RoomKind = 'private' | 'public';
/**
 * Server-side phase of a public room. filling: joins open, countdown runs.
 * locked: the last seconds before the start (or full); no joins. loading/racing:
 * the start handshake and the race. intermission: results + track vote + refill.
 */
export type PubPhase = 'filling' | 'locked' | 'loading' | 'racing' | 'intermission';
/** Why the server took you out of the wait list or a public room. */
export type CancelReason = 'cancel' | 'afk';
export type NoticeKind = 'host-left' | 'player-joined' | 'player-left' | 'player-dropped' | 'player-back';

export interface PlayerView {
  id: string;
  name: string;
  ready: boolean;
  ping: number | null;
  host: boolean;
  connected: boolean;
  inRace: boolean;
  loadout: Loadout;
  /** Public rooms only: this player's track vote (intermission), or null. */
  vote?: TrackId | null;
  /** Public rooms only: this player pressed "Start now". */
  startNow?: boolean;
  /** IDENTITY: the Kaspa address of a signed-in player (Tip, profile link); absent for guests. */
  addr?: string;
  /** IDENTITY: badge ids of a signed-in player (`BADGES` in identity.ts). */
  badges?: string[];
}

export interface ResultRow {
  place: number;
  seat: number;
  name: string;
  id: string | null;
  isBot: boolean;
  finishTick: number | null;
  /** Race time from GO, ms (integer), or null if it did not finish. */
  timeMs: number | null;
  fish: number;
  /** Kaspa coins taken. Optional: older servers do not send it. */
  coins?: number;
  loadout: Loadout | null;
  /** Did not finish: still racing when the race ended (finish window or hard cap). */
  dnf: boolean;
  /** Auto-driven by the bot for part of the race (AFK): shown as "auto", never prize-eligible. */
  auto: boolean;
  /** Race time (ms) at each split checkpoint, or null where it was not reached. */
  splitsMs: (number | null)[];
  /** IDENTITY: the Kaspa address of a signed-in racer (Tip the winner); absent for guests and bots. */
  addr?: string;
  /** CHAIN (v3): this racer's move records on Kaspa (absent when the race was not on chain for this seat). */
  chain?: ChainResultWire;
}

export interface RaceResults {
  raceNo: number;
  track: TrackId;
  finishHash: string;
  endTick: number;
  rows: ResultRow[];
}

export interface RoomView {
  code: string;
  state: RoomState;
  track: TrackId;
  /** Bots fill the race to 10 (public rooms; a private room with bots at 9). Kept for older pages. */
  fillBots: boolean;
  /**
   * Private rooms: the host's bot count, 0..SEATS-1. The race has humans + min(bots, SEATS - humans) seals,
   * so humans who join push the latest bots aside (and they come back if a seat frees). Public rooms: absent.
   */
  bots?: number;
  hostId: string;
  maxPlayers: number;
  expiresAt: number;
  raceNo: number;
  players: PlayerView[];
  results: RaceResults | null;
  /** 'private' (created with a code, has a host) or 'public' (Quick Race, no host). Absent = private (v1). */
  kind?: RoomKind;
  /** Public rooms only: the matchmaking state. */
  pub?: PubView | null;
  /** CHAT: what chat this room allows (absent = a server without chat). */
  chat?: ChatMode;
  /** CHAIN (v3): the room's chat salt (16 bytes hex; members only, gone with the room): the chat fingerprints' key. */
  chainSalt?: string;
}

/** Public room state. Times are server-clock ms (compare with `now`, the server time of this view). */
export interface PubView {
  phase: PubPhase;
  /** Server time of this view: `startAt - now` is the time left, whatever the client's clock offset. */
  now: number;
  /** When the start handshake begins (raceLoad). 0 while loading/racing. */
  startAt: number;
  /** No joins from here on (startAt - 5 s); the big 5-4-3-2-1. */
  lockAt: number;
  /** The track vote is open until this time (intermission only), else 0. */
  voteUntil: number;
  /** "Start now" can be pressed from this time on (0 = not offered). */
  startNowAt: number;
  /** Humans in the room (connected or inside the reconnect grace). */
  humans: number;
  /** Seats per race (10): the "6 / 10 racers" denominator. */
  seats: number;
  votes: Record<TrackId, number>;
  /** The track the next race will use (the vote leader while it is open; prefetch it). */
  nextTrack: TrackId;
  /** Humans who pressed "Start now"; the start moves up when every connected human has. */
  startNow: number;
}

/** GET /stats on the public port (cached ~2 s): no codes, no names. */
export interface PublicStats {
  /** Players in rooms plus players waiting for a seat. */
  online: number;
  /** Players with a seat in a running race. */
  racing: number;
  publicRooms: number;
  /** Public rooms a Quick Race can join now. */
  filling: number;
}

export interface RaceHuman {
  seat: number;
  id: string;
  name: string;
  loadout: Loadout;
}

export interface RaceInfo {
  id: number;
  track: TrackId;
  seed: number;
  seats: number;
  humans: RaceHuman[];
  bots: number[];
  /** Your seat, or -1 when you have none in this race. */
  you: number;
  inputDelay: number;
  /** CHAIN (v3): the race's chain id and batch window (absent = not on chain). */
  chain?: RaceChainWire;
}

/** [seq, tick, actionCode] */
export type WireInput = [number, number, number];
/** [tick, seat, actionCode, seq] (seq 0 = injected by the server) */
export type WireFrame = [number, number, number, number];

// ---------- client -> server ----------
export type ClientMsg =
  // fp: simFingerprint() of the page's build (absent from pages older than the fingerprint)
  | { t: 'create'; v: number; name: string; loadout?: Partial<Loadout>; fp?: string }
  | { t: 'join'; v: number; room: string; name: string; loadout?: Partial<Loadout>; fp?: string }
  | { t: 'resume'; v: number; room: string; token: string; fp?: string }
  | { t: 'leave' }
  | { t: 'ready'; ready: boolean }
  | { t: 'loadout'; loadout: Partial<Loadout> }
  | { t: 'name'; name: string }
  // chat (CHAT): private-room host only; false = typing off (quick chat stays)
  // bots (private rooms, host): how many test bots race, 0..SEATS-1 (seats = humans + min(bots, free seats)).
  // The older boolean fillBots still works: true = 9 (fill to 10), false = 0.
  | { t: 'settings'; track?: TrackId; fillBots?: boolean; bots?: number; chat?: boolean }
  | { t: 'start' }
  | { t: 'loaded'; race: number }
  | { t: 'in'; race: number; i: WireInput[] }
  | { t: 'resync'; race: number }
  | { t: 'ping'; c: number; rtt?: number }
  // v2, public matchmaking
  | { t: 'queue'; v: number; name: string; loadout?: Partial<Loadout>; fp?: string }
  | { t: 'cancel' }
  | { t: 'vote'; track: TrackId }
  | { t: 'startNow'; on: boolean }
  // CHAT (lobby chat, additive in v2): a typed line, or a quick-chat preset (q) / emote (e)
  | { t: 'chat'; text: string }
  | { t: 'quick'; q?: number; e?: number }
  // the lobby's "Kaspa Love" heart throw (additive): one per press. Older pages send this; it is the
  // Heart emote (emotes.ts: where, and one at a time per player)
  | { t: 'love' }
  // EMOTES (additive): the emote picker's Heart / Fish Snack / Coin Flip (e: EmoteId)
  | { t: 'emote'; e: number }
  // IDENTITY (additive in v2): the play session token (`/play/session`); '' signs out on this socket
  | { t: 'auth'; token: string }
  // CHAIN (v3): a signed transaction for the server to check and relay to Kaspa: a move batch (race + seat from the
  // payload), a chat record (seq = the line's room sequence number), an emote record (its emotes' seqs are in the
  // payload) or a refund (withdraw). `id` is echoed in chainAck.
  | { t: 'chainTx'; kind: ChainTxKind; id: number; race?: number; seq?: number; tx: ChainTxWire }
  | ReportMsg;

/** The client's end-of-race report: how the race ran on this machine (integers). */
export interface ReportMsg {
  t: 'report';
  race: number;
  fpsAvg: number;
  fpsLow1: number;
  rttP50: number;
  rttP99: number;
  rollbacks: number;
  mismatches: number;
  /** Rollback corrections drawn (smoothed + snapped). */
  corrections: number;
  /** The tier the race ran on. Old clients send only 'high' | 'medium'. */
  quality: ReportTier;
  /** devicePixelRatio x 10. */
  dpr10: number;
  // ---- adaptive quality (all optional, aggregate buckets only: no GPU names, no ids) ----
  /** The real tier (clients keep `quality` to high | medium so an older server still counts them). */
  tier?: ReportTier;
  /** Who chose the tier: Auto, the player, or a test URL flag. */
  src?: ReportSource;
  /** Coarse GPU family (a 10-value enum, never the renderer string). */
  gpu?: GpuClass;
  /** Display refresh bucket (Hz). */
  hz?: RefreshBucket;
  /** Frame cap: 0 = display rate, 30 = the 30 fps mode. */
  cap?: 0 | 30;
  /** Deepest and median rung of the runtime ladder (0 = full tier). */
  rungMax?: number;
  rungP50?: number;
  /** 1 when the race ended at the tier's last rungs (the demotion zone). */
  deep?: 0 | 1;
  /** Render scale x 10 at race end. */
  scale10?: number;
  /** % of frames over 1.25x the target frame time. */
  missPct?: number;
  /** Lobby probe's predicted 720p frame time x 10 (ms), bucketed by the server. */
  probe10?: number;
  /** navigator.deviceMemory (GB, rounded) and min(cores, 16). */
  mem?: number;
  cores?: number;
}

export type ReportTier = 'low' | 'medium' | 'high' | 'ultra';
export type ReportSource = 'auto' | 'user' | 'url';
export const GPU_CLASSES = ['software', 'intel-old', 'intel-xe', 'amd-igpu', 'amd-dgpu', 'nvidia', 'apple-m', 'apple-gpu', 'mobile', 'unknown'] as const;
export type GpuClass = (typeof GPU_CLASSES)[number];
export const REFRESH_BUCKETS = [30, 60, 75, 90, 120, 144, 165] as const;
export type RefreshBucket = (typeof REFRESH_BUCKETS)[number];
/** Snap a measured refresh rate (Hz) to its report bucket (165 = 165 and above). */
export function refreshBucket(hz: number): RefreshBucket {
  let best: RefreshBucket = 60;
  let d = Infinity;
  for (const b of REFRESH_BUCKETS) {
    const e = Math.abs(b - hz);
    if (e < d) { d = e; best = b; }
  }
  return hz >= 165 ? 165 : best;
}

// ---------- server -> client ----------
export type ServerMsg =
  /**
   * `merged`: between races the server moved you, with everyone from your public
   * room, into a fuller public room (same id, token, name unless it clashed, loadout).
   */
  | { t: 'joined'; you: { id: string; token: string }; room: RoomView; resumed: boolean; merged?: boolean }
  | { t: 'room'; room: RoomView }
  | { t: 'notice'; kind: NoticeKind; name?: string; host?: string }
  | { t: 'closed'; reason: CloseReason }
  | { t: 'error'; code: ErrorCode; msg?: string }
  | { t: 'raceLoad'; race: RaceInfo }
  | { t: 'raceStart'; race: number; startAt: number; now: number }
  | { t: 'frames'; race: number; upTo: number; f: WireFrame[]; h?: [number, string][] }
  | { t: 'drop'; race: number; seq: number }
  | { t: 'snap'; race: number; snap: RaceSnapshot }
  | { t: 'raceEnd'; race: number; results: RaceResults; log: [number, number, number][] }
  | { t: 'pong'; c: number; s: number }
  // v2, public matchmaking. `joined` with room.kind 'public' is the "match found".
  | { t: 'queued'; pos: number; online: number }
  | { t: 'cancelled'; reason: CancelReason }
  // CHAT (additive in v2; older pages ignore them): a new line, the room's last lines (on joining,
  // a merge or a resume), and "not sent" to the sender only (`for` = ms left of an auto-mute)
  | { t: 'chatMsg'; line: ChatLine }
  | { t: 'chatHistory'; lines: ChatLine[] }
  | { t: 'chatRefused'; reason: ChatRefusal; for?: number }
  // a player in this room threw a heart (everyone sees their seal throw it; the sender too). `at`: the server time it
  // started (absent from older servers)
  // CHAIN (additive, on both): `seq` = the room's emote sequence number when emotes are on chain; `chain` 'pending' =
  // the sender records it (the sender's tab sends its record; every tab may show its "on Kaspa" tick when it lands)
  | { t: 'love'; from: string; at?: number; seq?: number; chain?: 'pending' }
  // EMOTES (additive; older pages ignore it): a player's Fish Snack or Coin Flip (the Heart goes out as 'love', so
  // older pages still see it), from the server time `at`
  | { t: 'emote'; from: string; e: number; at: number; seq?: number; chain?: 'pending' }
  // IDENTITY (additive in v2): the answer to `auth` (address null = not signed in: a bad or expired token)
  | { t: 'authed'; address: string | null; name: string | null }
  // CHAIN (v3): the relay's answer to a chainTx (txid when it parsed), Kaspa accepted a transaction (ms = submit to
  // accepted; seq + from = a chat line's dot, sent to the room), the server's batch window, this socket's deposit,
  // and "you sit out this race" (the coin is below the race gate: Top up to race).
  | { t: 'chainAck'; id: number; ok: boolean; txid?: string; reason?: ChainRefusal }
  // (`emotes` + from = an emote record's emote seqs, sent to the room; older pages only see a txid that is not theirs)
  | { t: 'chainLanded'; txid: string; ms: number; seq?: number; from?: string; emotes?: number[] }
  | { t: 'chainCadence'; ms: number; race?: number }
  | { t: 'deposit'; deposit: DepositWire | null }
  | { t: 'sitOut'; race: number; reason: 'top-up' | 'no-deposit' | 'expired' }
  // SHARE (additive; older pages ignore it): after raceEnd, to each human racer alone, the code of their race card
  // (`/r/<code>`, `/play/og/race/<code>.png`; the card is drawn from the server's record of that race)
  | { t: 'shareCode'; race: number; code: string };
