/**
 * Public matchmaking (Quick Race).
 *
 * The rules live here as small pure pieces with no clock of their own (every
 * call takes `now`), so the matchmaker is deterministic under a fake clock:
 * the timer of a public room, placement (fill the fullest room first), the
 * track vote, name suffixes, the FIFO wait list and the dodge cool-down.
 * RoomManager (rooms.ts) owns the rooms and calls these.
 */
import { MAX_PLAYERS, NAME_MAX, TRACK_IDS, nameKey } from '@kasseal/seal-race-net';
import type { PubPhase } from '@kasseal/seal-race-net';
import type { TrackId } from '@kasseal/seal-race-sim';
import type { PubConfig } from './config.ts';

/** Server-side timers of one public room. */
export interface PubState {
  phase: PubPhase;
  /** When the room opened (for the hard limit of its first race). */
  openedAt: number;
  /** Start of the current filling / intermission phase. */
  phaseAt: number;
  /** When the start handshake begins (raceLoad). */
  startAt: number;
  /** Never later than this (open + hardMs; race end + interMs). */
  hardAt: number;
  /** Never earlier than this (intermission: race end + 10 s, so people see their result). */
  minAt: number;
  /** The vote was decided for the coming race (or there is no vote: the first race). */
  votesClosed: boolean;
  /** Races this room has run. */
  races: number;
  /** Next merge attempt (a small room between races looks for a partner a few times a second). */
  mergeTryAt: number;
}

/** A new public room: filling, start in at most fillMs. */
export function openPub(now: number, cfg: PubConfig): PubState {
  return {
    phase: 'filling', openedAt: now, phaseAt: now, startAt: now + cfg.fillMs, hardAt: now + cfg.hardMs, minAt: 0, votesClosed: true, races: 0, mergeTryAt: 0,
  };
}

/** The race ended: results + vote + refill, then the next start. */
export function startIntermission(pub: PubState, humans: number, now: number, cfg: PubConfig): void {
  pub.phase = 'intermission';
  pub.phaseAt = now;
  pub.startAt = now + cfg.interMs;
  pub.hardAt = now + cfg.interMs;
  pub.minAt = now + cfg.interMinMs;
  pub.votesClosed = false;
  pub.races++;
  shorten(pub, humans, now, cfg);
}

/** No joins from here on. */
export function lockAt(pub: PubState, cfg: PubConfig): number {
  return pub.startAt - cfg.lockMs;
}

/** "Start now" can be pressed from here on. */
export function startNowAt(pub: PubState, cfg: PubConfig): number {
  return pub.phaseAt + cfg.soloSkipMs;
}

/** The vote is open until here (intermission only; 0 = no vote). */
export function voteUntil(pub: PubState, cfg: PubConfig): number {
  if (pub.phase !== 'intermission' || pub.votesClosed) return 0;
  return Math.min(lockAt(pub, cfg), Math.max(pub.phaseAt + cfg.voteMinMs, pub.startAt - cfg.voteCloseMs));
}

/** Placement may still put a newcomer into this room. */
export function joinable(pub: PubState, humans: number, now: number, cfg: PubConfig): boolean {
  return (pub.phase === 'filling' || pub.phase === 'intermission') && humans < MAX_PLAYERS && now < lockAt(pub, cfg) - cfg.joinCutoffMs;
}

/** The wait shrinks as the room fills: busyHumans+ → at most busyMs left; full → fullMs (never under the intermission floor). */
function shorten(pub: PubState, humans: number, now: number, cfg: PubConfig): void {
  if (humans >= MAX_PLAYERS) pub.startAt = Math.min(pub.startAt, Math.max(pub.minAt, now + cfg.fullMs));
  else if (humans >= cfg.busyHumans) pub.startAt = Math.min(pub.startAt, Math.max(pub.minAt, now + cfg.busyMs));
}

/** A human joined (humans = the count including them). */
export function onHumanJoin(pub: PubState, humans: number, now: number, cfg: PubConfig): void {
  shorten(pub, humans, now, cfg);
  // a newcomer gets a few seconds to see the lobby and fetch the track, never past the hard limit
  // (a full room keeps its short "full!" start)
  if (humans < MAX_PLAYERS && pub.startAt - now < cfg.lateMinMs) pub.startAt = Math.max(pub.startAt, Math.min(pub.hardAt, now + cfg.lateMinMs));
}

/** Every connected human pressed "Start now". */
export function onStartNow(pub: PubState, now: number, cfg: PubConfig): void {
  pub.startAt = Math.min(pub.startAt, Math.max(pub.minAt, now + cfg.startNowMs));
}

/** Votes per track. */
export function tally(votes: Iterable<TrackId | null>): Record<TrackId, number> {
  const out = Object.fromEntries(TRACK_IDS.map((t) => [t, 0])) as Record<TrackId, number>;
  for (const v of votes) if (v) out[v]++;
  return out;
}

/** Most votes wins; a tie keeps the current track; no votes alternates. */
export function decideTrack(votes: Record<TrackId, number>, current: TrackId): TrackId {
  let best: TrackId | null = null;
  let bestN = 0;
  let tie = false;
  for (const t of TRACK_IDS) {
    const n = votes[t];
    if (n > bestN) { best = t; bestN = n; tie = false; } else if (n === bestN && n > 0) tie = true;
  }
  if (bestN === 0) return otherTrack(current);
  if (tie) return current;
  return best!;
}

export function otherTrack(t: TrackId): TrackId {
  return TRACK_IDS[(TRACK_IDS.indexOf(t) + 1) % TRACK_IDS.length]!;
}

/** "Seal" → "Seal 2" (the first free number) when the name is taken in a public room; fits in NAME_MAX. */
export function suffixName(name: string, taken: readonly string[]): string {
  const used = new Set(taken.map(nameKey));
  if (!used.has(nameKey(name))) return name;
  for (let n = 2; n < 100; n++) {
    const tail = ` ${n}`;
    const base = name.slice(0, NAME_MAX - tail.length).trimEnd();
    const out = base + tail;
    if (!used.has(nameKey(out))) return out;
  }
  return name;
}

/** A room as placement sees it. */
export interface PlaceCandidate {
  pub: PubState;
  humans: number;
  /** Humans in the room from the newcomer's IP. */
  sameIp: number;
}

/** The fullest joinable room (ties: the earliest start), or null. */
export function pickRoom<T extends PlaceCandidate>(rooms: Iterable<T>, now: number, cfg: PubConfig): T | null {
  let best: T | null = null;
  for (const r of rooms) {
    if (!joinable(r.pub, r.humans, now, cfg) || r.sameIp >= cfg.ipCap) continue;
    if (!best || r.humans > best.humans || (r.humans === best.humans && r.pub.startAt < best.pub.startAt)) best = r;
  }
  return best;
}

/** FIFO of players with no seat yet (the server is at its room cap). */
export class WaitList<T extends { conn: unknown }> {
  readonly items: T[] = [];
  get size(): number { return this.items.length; }
  push(x: T): number { this.items.push(x); return this.items.length; }
  find(conn: unknown): T | undefined { return this.items.find((x) => x.conn === conn); }
  remove(conn: unknown): T | undefined {
    const i = this.items.findIndex((x) => x.conn === conn);
    return i < 0 ? undefined : this.items.splice(i, 1)[0];
  }
  /** 1-based position. */
  pos(conn: unknown): number { return this.items.findIndex((x) => x.conn === conn) + 1; }
}

/** Leaving a public room after its lock (or while loading) is a dodge; too many → a short cool-down. */
export class DodgeTracker {
  private readonly dodges = new Map<string, number[]>();
  private readonly until = new Map<string, number>();
  private readonly cfg: PubConfig;
  constructor(cfg: PubConfig) { this.cfg = cfg; }

  /** Record a dodge; true when it starts a cool-down. */
  add(ip: string, now: number): boolean {
    const list = (this.dodges.get(ip) ?? []).filter((t) => now - t < this.cfg.dodgeWindowMs);
    list.push(now);
    this.dodges.set(ip, list);
    if (this.cfg.dodgeLimit > 0 && list.length >= this.cfg.dodgeLimit) {
      this.until.set(ip, now + this.cfg.cooldownMs);
      this.dodges.delete(ip);
      return true;
    }
    return false;
  }

  /** ms of cool-down left for this IP (0 = none). */
  left(ip: string, now: number): number {
    const u = this.until.get(ip);
    return u === undefined || u <= now ? 0 : u - now;
  }

  sweep(now: number): void {
    for (const [ip, u] of this.until) if (u <= now) this.until.delete(ip);
    for (const [ip, l] of this.dodges) if (l.every((t) => now - t >= this.cfg.dodgeWindowMs)) this.dodges.delete(ip);
  }
}
