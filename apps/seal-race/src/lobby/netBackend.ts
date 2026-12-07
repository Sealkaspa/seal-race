/**
 * The room-server backend: wraps the net layer's store (`src/net`, owned by
 * NET) in the LobbyBackend interface. The net module is loaded lazily through
 * import.meta.glob, so the lobby builds and runs (with its local backends)
 * before or without it.
 *
 * Mapping (docs/NET_PROTOCOL.md): room.state 'lobby' → phase 'lobby'; 'loading' or
 * 'racing' → 'race'. Error codes → the lobby's room messages. A connection
 * error while creating a room → the caller falls back to the offline lobby.
 *
 * Quick Race: `net.quickRace` /
 * `cancel` / `vote` / `startNow` / `watchStats`, `room.kind`, `useNet.pub` (times
 * already on this page's clock), `queued` (pos 0 = asking, ≥ 1 = the wait list)
 * and `stats`. Read optionally, so an older net layer still works.
 */
import type { TrackId } from '../store';
import type { BackendEvents, Intent, LobbyBackend } from './backend';
import { inviteUrlFor } from './backend';
import { DEFAULT_LOADOUT } from './types';
import type { LobbyError, LobbyPlayer, LobbyResult, LobbySnapshot, Loadout } from './types';
import { lobbyErrorOf, toPubInfo } from './matchmaking';
import { MAX_BOTS, withBots } from './bots';
import type { PubLocal, RawPub, ServerStats } from './matchmaking';

// ---- the slice of the net store the lobby uses (kept structural, so NET can grow it freely) ----
interface NetPlayer { id: string; name: string; ready: boolean; ping: number | null; host: boolean; connected: boolean; loadout: Loadout }
interface NetRoomView {
  code: string; state: 'lobby' | 'loading' | 'racing'; track: TrackId; fillBots: boolean; hostId: string; players: NetPlayer[];
  /** Private rooms: the host's bot count (servers before it: only fillBots). */
  bots?: number;
  kind?: 'private' | 'public';
}
interface NetResultRow { place: number; name: string; id: string | null; isBot: boolean; timeMs: number | null; dnf?: boolean }
interface NetStateLike {
  status: 'offline' | 'connecting' | 'online' | 'reconnecting';
  view: 'none' | 'lobby' | 'race';
  room: NetRoomView | null;
  me: { id: string; name: string } | null;
  inviteUrl: string | null;
  results: { rows: NetResultRow[] } | null;
  error: { code: string; text: string } | null;
  notice: { kind: string; text: string; id: number } | null;
  race?: { goAt: number | null } | null;
  /** Quick Race under way (no seat yet): pos 0 = asking, ≥ 1 = the place in the server's wait list. */
  queued?: { pos: number; online?: number } | null;
  /** Public rooms: the matchmaking state, times in Date.now() ms. */
  pub?: RawPub | null;
  /** GET /stats while watched. */
  stats?: ServerStats | null;
}
interface NetStoreLike {
  getState(): NetStateLike;
  subscribe(fn: (s: NetStateLike, prev: NetStateLike) => void): () => void;
}
interface NetActionsLike {
  createRoom(name: string, loadout?: Partial<Loadout>): void;
  joinRoom(code: string, name: string, loadout?: Partial<Loadout>): void;
  leaveRoom(): void;
  setReady(b: boolean): void;
  setLoadout(l: Partial<Loadout>): void;
  setName(n: string): void;
  setTrack(id: TrackId): void;
  setFillBots(b: boolean): void;
  /** The host's bot count (private rooms); older net layers only have setFillBots. */
  setBots?(n: number): void;
  startRace(): void;
  backToLobby(): void;
  clearError(): void;
  /** Tell the server this racer's scene is built (only with netLaunch.deferLoaded). */
  reportLoaded?(): void;
  // Quick Race (optional until NET ships them)
  quickRace?(name: string, loadout?: Partial<Loadout>): void;
  cancel?(): void;
  vote?(track: TrackId): void;
  startNow?(on: boolean): void;
  watchStats?(on: boolean): void;
}
export interface NetModule {
  useNet: NetStoreLike;
  net: NetActionsLike;
  netLaunch?: { delayMs: number; deferLoaded?: boolean };
}

const found = import.meta.glob<NetModule>('../net/index.ts');
const loader = Object.values(found)[0];
let mod: NetModule | null = null;
let loading: Promise<NetModule | null> | null = null;

/** Loads the net layer if it is in the build; null if not (the lobby then uses its local backends). */
export function loadNet(): Promise<NetModule | null> {
  if (!loader) return Promise.resolve(null);
  loading ??= loader().then((m) => {
    mod = m;
    // the lobby plays its 3-2-1 and the swoop before the race scene mounts
    // the lobby switches to the race itself at the end of its swoop; this is only a safety net
    if (m.netLaunch) {
      m.netLaunch.delayMs = 12000;
      // 'loaded' goes out from the loading screen once the race scene has really drawn (if NET supports it)
      if (typeof m.net.reportLoaded === 'function') m.netLaunch.deferLoaded = true;
    }
    return m;
  }).catch((e: unknown) => { console.warn('net layer failed to load; lobby runs offline', e); return null; });
  return loading;
}
export function netModule(): NetModule | null { return mod; }
/** The race scene is built: tell the server (no-op without NET's deferred 'loaded'). */
export function netReportLoaded(): void {
  if (mod?.netLaunch?.deferLoaded) mod.net.reportLoaded?.();
}
/** Date.now() ms of GO for the room race being loaded (server-synced), or null until every racer has loaded. */
export function netGoAt(): number | null { return mod?.useNet.getState().race?.goAt ?? null; }
export function netAvailable(): boolean { return !!loader; }

/**
 * Server error code → lobby error card (lobby/matchmaking.ts). The server's rate limit
 * (SEAL_RACE_CREATE_BURST, refills every 2 min) once left the lobby on 'connecting' forever
 *; it now has its own "busy" card with Try again / Race solo.
 */
export const mapNetError = lobbyErrorOf;

export interface NetBackendEvents extends BackendEvents {
  /** A banner from the room (player joined/left, host passed on). */
  notice?(text: string): void;
  /** The room says: back in the lobby after a race (with its results). */
  backFromRace?(results: LobbyResult[]): void;
  /** Quick Race: on the wait list (every room busy), at this position. null = off it. */
  queued?(pos: number | null, online: number | null): void;
  /** The room is gone (closed, expired, lost connection) with the room's own text. */
  closed?(text: string | null): void;
  /** Removed from a public room for sitting out two races ("Still there?"). */
  stillThere?(): void;
  /** Between races the server merged small public rooms and moved you to a bigger one. */
  moved?(): void;
}

/** Notice kinds that mean "you were moved to another public room" (NET's merge between races). */
const MOVE_KINDS = new Set(['merged', 'moved', 'room-merged']);

export class NetRoomBackend implements LobbyBackend {
  readonly kind = 'net' as const;
  readonly canInvite = true;
  private unsub: (() => void) | null = null;
  private wantTrack: TrackId | null = null;
  private countdownAt = 0;
  private lastNotice = -1;
  private pendingStart = false;
  /** What this client remembers about the public room it is in (fields the server may not send). */
  private pubLocal: PubLocal & { code: string; phase: string } = { code: '', phase: '', seenAt: 0, startNowMine: false, myVote: null };
  /** Waiting for a Quick Race placement. */
  private queueing = false;
  /** The public room this client was last in (a different public code without leaving = a merge). */
  private lastPubCode = '';
  private lastMoveAt = 0;
  private emitMoved(): void {
    const now = Date.now();
    if (now - this.lastMoveAt < 4000) return;
    this.lastMoveAt = now;
    this.ev.moved?.();
  }
  private ev: NetBackendEvents;
  private m: NetModule;
  constructor(m: NetModule, ev: NetBackendEvents) { this.m = m; this.ev = ev; }

  private watch(): void {
    this.unsub?.();
    this.unsub = this.m.useNet.subscribe((s, prev) => this.onNet(s, prev));
  }

  create(name: string, loadout: Loadout, track: TrackId): void {
    this.wantTrack = track;
    this.watch();
    this.m.net.createRoom(name, loadout);
  }

  /** Take over a room the net layer is already in (it resumed one after a reload). */
  adopt(): void {
    this.watch();
    const st = this.m.useNet.getState();
    this.onNet(st, { ...st, view: st.view, room: null });
  }

  join(code: string, name: string, loadout: Loadout): void {
    this.watch();
    this.m.net.joinRoom(code, name, loadout);
  }

  /** Quick Race: ask the server for a seat in a public room. False if this build of the net layer has no matchmaking. */
  queue(name: string, loadout: Loadout): boolean {
    if (typeof this.m.net.quickRace !== 'function') return false;
    this.watch();
    this.queueing = true;
    this.m.net.quickRace(name, loadout);
    return true;
  }

  /** Leave the wait list or the public room. */
  cancel(): void {
    this.queueing = false;
    this.unsub?.();
    this.unsub = null;
    if (typeof this.m.net.cancel === 'function') this.m.net.cancel();
    else this.m.net.leaveRoom();
  }

  send(it: Intent): void {
    const n = this.m.net;
    switch (it.op) {
      case 'ready': n.setReady(it.value); break;
      case 'track': n.setTrack(it.value); break;
      case 'fillBots': n.setFillBots(it.value); break;
      case 'bots': if (n.setBots) n.setBots(it.value); else n.setFillBots(it.value > 0); break;
      case 'loadout': n.setLoadout(it.value); break;
      case 'name': n.setName(it.value); break;
      case 'start': {
        // the server wants the host ready too: ready first, start once the room shows it
        const st = this.m.useNet.getState();
        const mine = st.room?.players.find((p) => p.id === st.me?.id);
        if (mine?.ready) n.startRace();
        else { this.pendingStart = true; n.setReady(true); }
        break;
      }
      case 'returned': n.backToLobby(); break;
      case 'ping': break;
      case 'vote': this.pubLocal.myVote = it.value; n.vote?.(it.value); this.refresh(); break;
      case 'startNow': this.pubLocal.startNowMine = it.value; n.startNow?.(it.value); this.refresh(); break;
    }
  }

  leave(): void {
    this.unsub?.();
    this.unsub = null;
    this.m.net.leaveRoom();
  }

  /** Re-apply the current net state (after a local change such as my vote). */
  private refresh(): void {
    const st = this.m.useNet.getState();
    this.onNet(st, st);
  }

  private onNet(s: NetStateLike, prev: NetStateLike): void {
    if (!s.room && (s.status === 'reconnecting' || s.status === 'offline') && prev.status === 'connecting') {
      this.ev.error('unreachable');
      this.leave();
      return;
    }
    if (s.error && s.error !== prev.error) {
      const e = mapNetError(s.error.code);
      const text = s.error.text;
      this.m.net.clearError();
      if (e) { this.queueing = false; this.ev.error(e, text); if (e !== 'name') this.leave(); return; }
    }
    const notice = s.notice && s.notice.id !== this.lastNotice ? s.notice : null;
    if (notice) this.lastNotice = notice.id;
    // removed for sitting out two races: the "Still there?" card, not an error
    if (notice && (notice.kind === 'afk' || notice.kind === 'afk-removed')) {
      this.queueing = false;
      this.ev.stillThere?.();
      return;
    }
    // the wait list (every public room busy); pos 0 is the plain "asking"
    const q = s.queued ?? null;
    if (q !== (prev.queued ?? null)) this.ev.queued?.(q && q.pos > 0 ? q.pos : null, q?.online ?? null);
    // the room is gone under us (closed, expired, connection lost, taken out for being away): back to the
    // menu. The net layer clears the room first and posts its notice right after, so look a tick later
    if (!s.room && prev.room && !this.queueing) {
      setTimeout(() => {
        const st = this.m.useNet.getState();
        const n = st.notice;
        const fresh = n && n.id !== this.lastNotice ? n : notice;
        // a merge that passes through "no room" for a moment: stay subscribed, the new room follows
        if ((fresh && MOVE_KINDS.has(fresh.kind)) || st.queued || st.room) { if (fresh) this.lastNotice = fresh.id; this.emitMoved(); return; }
        this.unsub?.();
        this.unsub = null;
        if (fresh && fresh.kind === 'afk') this.ev.stillThere?.();
        else this.ev.closed?.(fresh?.text ?? null);
      }, 0);
      return;
    }
    if (notice && MOVE_KINDS.has(notice.kind)) this.emitMoved();
    if (notice && !MOVE_KINDS.has(notice.kind)) this.ev.notice?.(notice.text);
    const room = s.room;
    if (!room || !s.me) return;
    if (room.kind === 'public') {
      if (this.lastPubCode && room.code !== this.lastPubCode) this.emitMoved();
      this.lastPubCode = room.code;
    } else this.lastPubCode = '';
    if (this.queueing) { this.queueing = false; this.ev.queued?.(null, null); }
    // the host's first snapshot: carry over the track picked on the title screen
    if (this.wantTrack && room.hostId === s.me.id) {
      if (room.track !== this.wantTrack) this.m.net.setTrack(this.wantTrack);
      this.wantTrack = null;
    }
    if (this.pendingStart && room.state === 'lobby' && room.players.find((p) => p.id === s.me!.id)?.ready) {
      this.pendingStart = false;
      this.m.net.startRace();
    }
    const racing = room.state !== 'lobby';
    if (racing && prev.room?.state === 'lobby') this.countdownAt = Date.now();
    if (!racing) this.countdownAt = 0;
    if (s.view === 'lobby' && prev.view === 'race' && s.results) {
      this.ev.backFromRace?.(s.results.rows.map((r) => ({ place: r.place, name: r.name, playerId: r.id, timeS: r.timeMs === null ? null : r.timeMs / 1000, dnf: r.dnf ?? r.timeMs === null })));
    }
    const humans: LobbyPlayer[] = room.players.filter((p) => p.connected !== false).map((p, i) => ({
      id: p.id, name: p.name, slot: i, ready: p.ready, host: p.host || p.id === room.hostId, ping: p.ping,
      loadout: { ...DEFAULT_LOADOUT, ...p.loadout },
    }));
    // a private room's bots stand on their pedestals already (public rooms get theirs only at the start)
    const bots = room.bots ?? (room.fillBots ? MAX_BOTS : 0);
    const players = room.kind === 'public' ? humans : withBots(humans, bots);
    const snap: LobbySnapshot = {
      status: s.status === 'online' ? 'open' : s.status === 'offline' ? 'closed' : 'connecting',
      code: room.code,
      inviteUrl: s.inviteUrl ?? inviteUrlFor(room.code),
      youId: s.me.id,
      hostId: room.hostId,
      players,
      track: room.track,
      fillBots: room.fillBots,
      bots,
      phase: racing ? (this.countdownAt > Date.now() ? 'countdown' : 'race') : 'lobby',
      countdownAt: this.countdownAt,
      seed: 0,
      error: null,
      lastResults: null,
      kind: room.kind ?? 'private',
      pub: room.kind === 'public' ? this.pubOf(room, s.pub ?? {}) : null,
    };
    this.ev.state(snap);
    if (snap.phase === 'countdown') setTimeout(() => this.onNet(this.m.useNet.getState(), this.m.useNet.getState()), this.countdownAt - Date.now() + 20);
  }

  /** The room's pub block, with local stand-ins for fields the net layer leaves out. */
  private pubOf(room: NetRoomView, raw: RawPub) {
    const L = this.pubLocal;
    const phase = raw.phase ?? 'filling';
    // a new room, or a new waiting round (into filling / intermission): Start now starts over; a new vote between races
    if (L.code !== room.code || (phase !== L.phase && (phase === 'filling' || phase === 'intermission'))) {
      L.seenAt = Date.now();
      L.startNowMine = false;
      if (L.code !== room.code || phase === 'intermission') L.myVote = null;
    }
    L.code = room.code;
    L.phase = phase;
    return toPubInfo(raw, room.track, L);
  }
}
