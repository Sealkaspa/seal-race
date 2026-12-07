/**
 * Quick Race UI state (MATCHMAKING_PLAN sections 2 and 3), as pure functions:
 * which overlay shows, the public-room banner and its countdown, the Start
 * now button, the track vote, the menu's "N racing now" line, and the
 * mapping from server error codes to the lobby's error cards.
 *
 * No stores, no DOM: the lobby store, the overlay and the tests use it.
 */
import type { TrackId } from '../store';
import type { LobbyError, PubInfo, PubPhase } from './types.ts';
import { LOBBY_SIZE } from './types.ts';

/** Start now appears this long after a public room opens (PUB_SOLO_SKIP_MS). */
export const SKIP_AFTER_MS = 10_000;
/** Votes close this long before the start (MATCHMAKING_PLAN 3.6). */
export const VOTE_CLOSE_MS = 10_000;
/** The big 5-4-3-2-1 takes over the banner for the last seconds. */
export const BIG_COUNT_S = 5;
/** From this many humans the server shortens the wait (PUB_BUSY_HUMANS). */
export const BUSY_HUMANS = 6;
/** The menu polls /stats this often while it is open. */
export const STATS_EVERY_MS = 10_000;

export const TRACK_NAMES: Readonly<Record<TrackId, string>> = { 'glacier-run': 'Glacier Run', 'ice-canyon': 'Ice Canyon' };

// ------------------------------------------------------------------ which overlay

export interface OverlayInput {
  nameAsk: boolean;
  error: LobbyError;
  stillThere: boolean;
  menu: boolean;
  searching: boolean;
  queuePos: number | null;
}
export type Overlay = 'name' | 'error' | 'still-there' | 'queued' | 'searching' | 'menu' | 'room';

/** The one overlay the lobby shows, in priority order. */
export function overlayOf(s: OverlayInput): Overlay {
  if (s.nameAsk) return 'name';
  if (s.error) return 'error';
  if (s.stillThere) return 'still-there';
  if (s.queuePos !== null) return 'queued';
  if (s.searching) return 'searching';
  if (s.menu) return 'menu';
  return 'room';
}

// ------------------------------------------------------------------ server → lobby

/**
 * The public-room block as the net layer gives it (`useNet.pub`, NET's NetPubView): the server's
 * pub view plus its times on this page's clock (`*Ms`, Date.now() ms, 0 = none). Every field is
 * optional here, for slack across builds.
 */
export interface RawPub {
  phase?: string;
  startsAtMs?: number;
  lockAtMs?: number;
  voteUntilMs?: number;
  startNowAtMs?: number;
  humans?: number;
  votes?: Partial<Record<TrackId, number>>;
  nextTrack?: TrackId;
  startNow?: number;
  myStartNow?: boolean;
  myVote?: TrackId | null;
}

/** What the client remembers about a public room, for fields the net layer leaves out. */
export interface PubLocal {
  /** Date.now() when this client first saw the room in this waiting round (filling or intermission). */
  seenAt: number;
  startNowMine: boolean;
  myVote: TrackId | null;
}

const PHASES: readonly PubPhase[] = ['filling', 'locked', 'loading', 'racing', 'intermission'];

/**
 * Normalise the net layer's pub block. Missing fields get stand-ins: the start 40 s after this
 * client first saw the room, Start now after 10 s, the vote until 10 s before the start, my own
 * press and vote as tracked locally.
 */
export function toPubInfo(raw: RawPub, track: TrackId, local: PubLocal): PubInfo {
  const phase = PHASES.includes(raw.phase as PubPhase) ? (raw.phase as PubPhase) : 'filling';
  const startAt = raw.startsAtMs && raw.startsAtMs > 0 ? raw.startsAtMs : local.seenAt + 40_000;
  return {
    phase,
    startAt,
    lockAt: raw.lockAtMs && raw.lockAtMs > 0 ? raw.lockAtMs : startAt - 5_000,
    humans: Math.max(0, Math.min(LOBBY_SIZE, raw.humans ?? 0)),
    votes: { 'glacier-run': raw.votes?.['glacier-run'] ?? 0, 'ice-canyon': raw.votes?.['ice-canyon'] ?? 0 },
    nextTrack: raw.nextTrack ?? track,
    startNow: raw.startNow ?? 0,
    // 0 from the server = not offered
    skipAt: raw.startNowAtMs === undefined ? local.seenAt + SKIP_AFTER_MS : raw.startNowAtMs > 0 ? raw.startNowAtMs : Infinity,
    voteUntil: raw.voteUntilMs === undefined ? (phase === 'intermission' ? startAt - VOTE_CLOSE_MS : 0) : raw.voteUntilMs,
    startNowMine: raw.myStartNow ?? local.startNowMine,
    myVote: raw.myVote !== undefined ? raw.myVote : local.myVote,
  };
}

/** Server error code → the lobby's error card (null = not shown as a card). */
export function lobbyErrorOf(code: string): LobbyError {
  switch (code) {
    case 'room-full': return 'full';
    case 'room-closed': case 'room-not-found': case 'race-in-progress': return 'closed';
    case 'room-expired': return 'expired';
    case 'bad-name': case 'name-taken': return 'name';
    case 'connection': return 'unreachable';
    // the server's rate limit (create/join/queue burst): a card of its own with Try again / Race solo, never a hang
    case 'rate-limited': return 'busy';
    case 'queue-cooldown': return 'cooldown';
    case 'server-full': return 'server-full';
    default: return null;
  }
}

// ------------------------------------------------------------------ banner + countdown

export function fmtClock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export interface Banner {
  /** 'Public race' while filling, 'Next race' between races, 'Starting' once loading. */
  title: string;
  track: string;
  /** "6 / 10 racers" */
  count: string;
  /** "starts in 0:24" / "next race in 0:25" / "starting…" */
  timer: string;
  /** ms to the start (0 once due). */
  left: number;
  /** The big 5-4-3-2-1 number for the last seconds, else null. */
  big: number | null;
  full: boolean;
  /** A small second line for long waits ("starts sooner once 6 are here"), or null. */
  sub: string | null;
}

export function pubBanner(pub: PubInfo, track: TrackId, now: number): Banner {
  const left = Math.max(0, pub.startAt - now);
  const between = pub.phase === 'intermission';
  const going = pub.phase === 'loading' || pub.phase === 'racing';
  const secs = Math.ceil(left / 1000);
  const big = !going && !between && left > 0 && secs <= BIG_COUNT_S ? secs : null;
  return {
    title: between ? 'Next race' : 'Public race',
    track: TRACK_NAMES[between ? pub.nextTrack : track],
    count: `${pub.humans} / ${LOBBY_SIZE} racers`,
    timer: going || left === 0 ? 'starting…' : `${between ? 'next race in' : 'starts in'} ${fmtClock(left)}`,
    left,
    big,
    full: pub.humans >= LOBBY_SIZE,
    sub: !between && !going && big === null && pub.humans < BUSY_HUMANS && left > 20_000 ? `starts sooner once ${BUSY_HUMANS} are here` : null,
  };
}

/**
 * The banner's bar: the share of this wait still left (1 = just opened, 0 = starting). `total` is the
 * longest wait seen this round (waits run 40–90 s and shorten as the room fills), so the bar never sits full.
 */
export function waitShare(left: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(1, left / total));
}

// ------------------------------------------------------------------ Start now

export interface StartNowState {
  show: boolean;
  /** ms until the button appears (filling, not yet offered), else null. */
  unlockIn: number | null;
  pressed: boolean;
  /** Humans who pressed / humans in the room. */
  have: number;
  need: number;
  label: string;
  hint: string;
}

/** Start now: shown after 10 s while the room fills; every human must press it (MATCHMAKING_PLAN 3.3). */
export function startNowState(pub: PubInfo, now: number): StartNowState {
  const need = Math.max(1, pub.humans);
  const have = Math.min(need, Math.max(pub.startNow, pub.startNowMine ? 1 : 0));
  const show = pub.phase === 'filling' && now >= pub.skipAt && pub.startAt - now > BIG_COUNT_S * 1000;
  const solo = need === 1;
  const unlockIn = pub.phase === 'filling' && !show && Number.isFinite(pub.skipAt) && now < pub.skipAt && pub.startAt - pub.skipAt > BIG_COUNT_S * 1000
    ? pub.skipAt - now : null;
  let label = solo ? 'Start now with bots' : 'Start now';
  let hint = solo ? "Don't want to wait? Start now and test bots fill the empty seats" : `${have} / ${need} want to start now · everyone has to press it`;
  if (pub.startNowMine) {
    label = 'Waiting for the others';
    hint = solo ? 'Starting…' : `${have} / ${need} want to start now · press again to cancel`;
  }
  return { show, unlockIn, pressed: pub.startNowMine, have, need, label, hint };
}

// ------------------------------------------------------------------ track vote

export interface VoteState {
  /** The track cards are vote buttons (between races, until the server's vote deadline). */
  open: boolean;
  votes: Record<TrackId, number>;
  leading: TrackId;
  mine: TrackId | null;
}

export function voteState(pub: PubInfo, now: number): VoteState {
  return {
    open: pub.phase === 'intermission' && now < pub.voteUntil,
    votes: pub.votes,
    leading: pub.nextTrack,
    mine: pub.myVote,
  };
}

// ------------------------------------------------------------------ menu

export interface ServerStats { online: number; racing: number; publicRooms: number; filling: number }

/** "23 racing now · 4 rooms" (null until the first answer). */
export function statsLine(s: ServerStats | null): string | null {
  if (!s) return null;
  const racing = Math.max(0, s.racing | 0);
  const online = Math.max(racing, s.online | 0);
  if (online === 0) return 'Nobody racing right now · test bots fill the seats';
  const rooms = s.publicRooms | 0;
  const head = racing > 0 ? `${racing} racing now` : `${online} online`;
  return rooms > 0 ? `${head} · ${rooms} ${rooms === 1 ? 'room' : 'rooms'}` : head;
}

/** A room code from what a player typed or pasted: a bare code, or an invite link with ?room=CODE. */
export function parseRoomCode(input: string): string | null {
  const t = input.trim();
  if (!t) return null;
  const m = /[?&]room=([A-Za-z0-9]{4,12})\b/.exec(t);
  if (m) return m[1]!.toUpperCase();
  const bare = t.replace(/[\s-]/g, '');
  return /^[A-Za-z0-9]{4,12}$/.test(bare) ? bare.toUpperCase() : null;
}
