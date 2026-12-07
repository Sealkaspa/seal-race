/**
 * Rooms and the lobby, independent of the transport: a connection is anything
 * with `send`. The WebSocket layer (server.ts) feeds parsed messages in, and
 * calls pump(now) on a short timer to run races, flush frames and expire rooms.
 * Tests drive the same class with fake connections and a fake clock.
 */
import {
  INPUT_DELAY_TICKS, MAX_PLAYERS, TRACK_IDS, simFingerprint, PROTOCOL_VERSION, acceptedVersions, checkName, nameKey, normalizeRoomCode, sanitizeLoadout, shortAddress,
  EMOTE_HEART, EmoteFloodGuard,
} from '@kasseal/seal-race-net';
import type { EmoteId } from '@kasseal/seal-race-net';
import type {
  ClientMsg, CloseReason, ErrorCode, Loadout, NetRaceSetup, NoticeKind, PlayerView, PubPhase, PubView, PublicStats, RaceInfo, RaceResults,
  RaceChainWire, RoomKind, RoomState, RoomView, ServerMsg,
} from '@kasseal/seal-race-net';
import { SEATS } from '@kasseal/seal-race-sim';
import type { TrackId } from '@kasseal/seal-race-sim';
import type { ServerConfig } from './config.ts';
import { newPlayerId, newRoomCode, newSeed, newToken, sameToken } from './codes.ts';
import { KeyedLimiter } from './limits.ts';
import {
  DodgeTracker, WaitList, decideTrack, joinable, lockAt, onHumanJoin, onStartNow, openPub, pickRoom, startIntermission, startNowAt,
  suffixName, tally, voteUntil,
} from './matchmaker.ts';
import type { PubState } from './matchmaker.ts';
import { ServerMetrics } from './metrics.ts';
import { ServerRace } from './race.ts';
import { ChatHub } from './chat.ts'; // CHAT
import type { Identity } from './identity/service.ts'; // IDENTITY
import type { ChainGame } from './identity/chain/game.ts'; // CHAIN

/** Builds the authoritative race (tests and the matchmaking simulation may pass a lighter one). */
export type RaceFactory = (id: number, setup: NetRaceSetup, startAt: number) => ServerRace;

export interface Conn {
  /** Client IP (already resolved through a trusted proxy). */
  readonly ip: string;
  send(msg: ServerMsg): void;
  /** Send an already-serialised message (a room broadcast is serialised once). */
  sendText?(text: string, type: ServerMsg['t']): void;
}

export interface Player {
  readonly id: string;
  readonly token: string;
  name: string;
  loadout: Loadout;
  ready: boolean;
  ping: number | null;
  joinOrder: number;
  conn: Conn | null;
  droppedAt: number | null;
  /** Seat in the running/loading race, or -1. */
  seat: number;
  loaded: boolean;
  lastResync: number;
  /** Race id of the last end-of-race report taken from this player. */
  reportedRace: number;
  /** IP of the player's socket (public rooms: per-IP cap). */
  ip: string;
  /** Public rooms: server time of the Quick Race press, until their first race starts (wait metric). */
  queuedAt: number | null;
  /** Public rooms: the last race id this player sent an input in. */
  inputRace: number;
  /** Public rooms: races in a row with no input (AFK removal). */
  idleRaces: number;
  /** Public rooms: track vote (intermission) and "Start now". */
  vote: TrackId | null;
  startNow: boolean;
  /** IDENTITY: the Kaspa address of a signed-in player, and the name they typed before signing in. */
  address?: string | null;
  typedName?: string;
}

export interface Room {
  readonly code: string;
  readonly createdAt: number;
  lastActivity: number;
  state: RoomState;
  track: TrackId;
  fillBots: boolean;
  /** Private rooms: the host's bot count 0..SEATS-1 (race seats = humans + min(bots, SEATS - humans)). */
  bots: number;
  hostId: string;
  players: Player[];
  raceNo: number;
  results: RaceResults | null;
  race: ServerRace | null;
  pendingRace: RaceInfo | null;
  loadDeadline: number;
  nextJoin: number;
  lastPingBroadcast: number;
  pingsDirty: boolean;
  kind: RoomKind;
  /** Public rooms: the matchmaking timers; null for private rooms. */
  pub: PubState | null;
  /** CHAIN: the running race's chain info per seat (resumes get it again). */
  chainSeats?: Map<number, RaceChainWire> | null;
}

/** A Quick Race player with no seat yet. */
interface WaitEntry {
  conn: Conn;
  name: string;
  loadout: Loadout;
  ip: string;
  /** Server time of the press. */
  at: number;
  /** Last position sent. */
  sentPos: number;
}

interface Tomb {
  reason: CloseReason;
  at: number;
  /** A public room merged into this one: resumes and links follow it. */
  mergedInto?: string;
}

/**
 * Seats of a private race: the humans plus the host's bots, at most SEATS (a host may want to race against one bot
 * or three). Humans who join take the seats of the most recently added bots.
 */
export function privateSeats(humans: number, bots: number): number {
  return Math.min(SEATS, humans + Math.max(0, Math.min(bots, SEATS - 1)));
}

/** A small public room between races looks for a merge partner at most this often. */
const MERGE_RETRY_MS = 250;
/** Room view broadcasts carrying only ping changes go out at most this often. */
const PING_BROADCAST_MS = 5_000;

export class RoomManager {
  readonly rooms = new Map<string, Room>();
  private readonly tombs = new Map<string, Tomb>();
  private readonly byConn = new Map<Conn, { room: Room; player: Player }>();
  private readonly createLimit: KeyedLimiter;
  private readonly joinLimit: KeyedLimiter;
  private readonly cfg: ServerConfig;
  private readonly clock: () => number;
  private lastSweep = 0;
  readonly metrics: ServerMetrics;
  /** Race seeds: crypto-random in production; tests inject fixed ones so a race is reproducible. */
  private readonly seed: () => number;
  private readonly makeRace: RaceFactory;
  /** Quick Race players with no seat (FIFO), and the dodge cool-down. */
  readonly waitList = new WaitList<WaitEntry>();
  private readonly dodges: DodgeTracker;
  /** Public rooms opened so far: the first race alternates Glacier / Canyon by room. */
  private pubOpened = 0;
  /** IDENTITY: Kaspa sign-in, leaderboards and the shop (null = off: free play only). */
  identity: Identity | null = null;
  /** CHAIN: Race on Kaspa (null = every chain switch off: the game runs exactly as before). */
  chainGame: ChainGame | null = null;
  /** CHAIN: the signed-in address of each socket (set by `auth`, whether or not the socket is in a room). */
  private readonly connAddress = new Map<Conn, string>();
  /** EMOTES: the flood guard per player id (net emotes.ts; back to back is fine). */
  private readonly emoteFlood = new EmoteFloodGuard<string>();
  private lastQueueUpdate = -Infinity;
  private statsCache: { at: number; body: PublicStats } | null = null;
  /** CHAT: lobby chat (filter, rate limit, auto-mute, each room's last lines). */
  readonly chat: ChatHub;

  constructor(
    cfg: ServerConfig, clock: () => number, metrics: ServerMetrics = new ServerMetrics(), seed: () => number = newSeed,
    makeRace: RaceFactory = (id, setup, startAt) => new ServerRace(id, setup, startAt),
  ) {
    this.cfg = cfg;
    this.clock = clock;
    this.metrics = metrics;
    this.seed = seed;
    this.makeRace = makeRace;
    this.dodges = new DodgeTracker(cfg.pub);
    this.chat = new ChatHub(cfg.chat, metrics); // CHAT
    metrics.maxRooms.set(cfg.maxRooms);
    this.createLimit = new KeyedLimiter(cfg.createBurst, cfg.createRefillMs);
    this.joinLimit = new KeyedLimiter(cfg.joinBurst, cfg.joinRefillMs);
  }

  get playerCount(): number {
    let n = 0;
    for (const r of this.rooms.values()) n += r.players.length;
    return n;
  }

  /** A race is loading or running: the pump must run at tick resolution. */
  get active(): boolean {
    for (const r of this.rooms.values()) if (r.state !== 'lobby') return true;
    return false;
  }

  /** Fill the live gauges (called before a scrape). */
  collect(): void {
    const m = this.metrics;
    const by: Record<RoomState, number> = { lobby: 0, loading: 0, racing: 0 };
    let players = 0, racers = 0;
    for (const r of this.rooms.values()) {
      by[r.state]++;
      players += r.players.length;
      if (r.state === 'racing') racers += r.players.filter((p) => p.seat >= 0 && p.conn !== null).length;
    }
    for (const st of Object.keys(by) as RoomState[]) m.rooms.set(by[st], { state: st });
    m.players.set(players);
    m.racing.set(racers);
    const phases: Record<PubPhase, number> = { filling: 0, locked: 0, loading: 0, racing: 0, intermission: 0 };
    for (const r of this.rooms.values()) if (r.pub) phases[r.pub.phase]++;
    for (const ph of Object.keys(phases) as PubPhase[]) m.mmRooms.set(phases[ph], { phase: ph });
    m.mmWaitlist.set(this.waitList.size);
  }

  /** GET /stats: what the menu shows ("23 racing now · 4 rooms"). No codes, no names. Cached. */
  stats(now: number = this.clock()): PublicStats {
    const c = this.statsCache;
    if (c && now - c.at < this.cfg.pub.statsCacheMs) return c.body;
    let online = this.waitList.size, racing = 0, publicRooms = 0, filling = 0;
    for (const r of this.rooms.values()) {
      online += r.players.length;
      if (r.state === 'racing') for (const p of r.players) if (p.seat >= 0) racing++;
      if (r.pub) {
        publicRooms++;
        if (joinable(r.pub, r.players.length, now, this.cfg.pub)) filling++;
      }
    }
    const body = { online, racing, publicRooms, filling };
    this.statsCache = { at: now, body };
    return body;
  }

  /**
   * ms until the next public-room timer (lock, vote close, start) or wait-list
   * update is due; Infinity when there is none. The server's idle pump wakes for it.
   */
  wakeIn(now: number = this.clock()): number {
    let at = Infinity;
    const cfg = this.cfg.pub;
    for (const r of this.rooms.values()) {
      const pub = r.pub;
      if (!pub) continue;
      if (pub.phase === 'filling' || pub.phase === 'intermission') {
        at = Math.min(at, lockAt(pub, cfg));
        const v = voteUntil(pub, cfg);
        if (v > 0) at = Math.min(at, v);
        const m = pub.phaseAt + cfg.mergeDelayMs;
        if (pub.phase === 'intermission' && m > now && r.players.length <= cfg.mergeMaxHumans) at = Math.min(at, m);
      } else if (pub.phase === 'locked') at = Math.min(at, pub.startAt);
    }
    if (this.waitList.size > 0) at = Math.min(at, now + cfg.queueUpdateMs);
    return Math.max(0, at - now);
  }

  roomOf(conn: Conn): Room | null {
    return this.byConn.get(conn)?.room ?? null;
  }

  // ---------------------------------------------------------------- messages

  handle(conn: Conn, msg: ClientMsg): void {
    const now = this.clock();
    switch (msg.t) {
      case 'create':
      case 'join':
      case 'queue':
      case 'resume': {
        // a page on another sim/rules build must not race here (snapshots and hashes would not fit)
        const bad = this.buildMismatch(msg.v, msg.fp);
        if (bad) return this.err(conn, bad);
        // CHAIN: with a wallet required, a socket must be signed in before it queues, creates or joins
        if (this.chainGame?.cfg.walletRequired && msg.t !== 'resume' && !this.connAddress.has(conn)) return this.err(conn, 'signin-required');
        if (msg.t !== 'queue') this.unqueue(conn);
        if (msg.t === 'create') return this.onCreate(conn, msg.v, msg.name, msg.loadout, now);
        if (msg.t === 'join') return this.onJoin(conn, msg.v, msg.room, msg.name, msg.loadout, now);
        if (msg.t === 'queue') return this.onQueue(conn, msg.name, msg.loadout, now);
        return this.onResume(conn, msg.v, msg.room, msg.token, now);
      }
      case 'cancel': return this.onCancel(conn, now);
      case 'auth': return this.onAuth(conn, msg.token, now); // IDENTITY
      case 'ping': {
        conn.send({ t: 'pong', c: msg.c, s: Math.round(now) });
        const at = this.byConn.get(conn);
        if (at && msg.rtt !== undefined) {
          const p = Math.max(0, Math.min(9999, msg.rtt));
          if (at.player.ping !== p) { at.player.ping = p; at.room.pingsDirty = true; }
        }
        return;
      }
      default: break;
    }
    const at = this.byConn.get(conn);
    if (!at) {
      // leaving the wait list is a cancel
      if (msg.t === 'leave' && this.waitList.find(conn)) return this.onCancel(conn, now);
      return this.err(conn, 'not-in-room');
    }
    const { room, player } = at;
    switch (msg.t) {
      case 'leave': return this.removePlayer(room, player, 'left', now);
      case 'vote': {
        const pub = room.pub;
        if (!pub) return this.err(conn, 'not-public');
        // one vote per human; it can change while the vote is open
        if (pub.phase !== 'intermission' || now >= voteUntil(pub, this.cfg.pub) || player.vote === msg.track) return;
        player.vote = msg.track;
        return this.touch(room, now);
      }
      case 'startNow': {
        const pub = room.pub;
        if (!pub) return this.err(conn, 'not-public');
        if ((pub.phase !== 'filling' && pub.phase !== 'intermission') || player.startNow === msg.on) return;
        if (msg.on && now < startNowAt(pub, this.cfg.pub)) return;
        player.startNow = msg.on;
        this.touch(room, now);
        return this.pumpPub(room, now);
      }
      case 'ready':
        if (room.state !== 'lobby' || room.pub) return;
        player.ready = msg.ready;
        return this.touch(room, now);
      case 'loadout': {
        if (room.state !== 'lobby') return;
        const l = sanitizeLoadout(msg.loadout, this.identity?.unlocked(player.address)); // IDENTITY: owned shop items
        if (!l) return this.err(conn, 'bad-loadout');
        player.loadout = l;
        return this.touch(room, now);
      }
      case 'name': {
        if (room.state !== 'lobby') return;
        if (player.address) return; // IDENTITY: a signed-in player shows their Kaspa name
        const c = checkName(msg.name);
        if (!c.ok) return this.err(conn, 'bad-name', c.reason);
        const others = room.players.filter((p) => p !== player).map((p) => p.name);
        // strangers never hit name-taken in a public room: the server adds a number
        if (room.pub) player.name = suffixName(c.name, others);
        else if (others.some((n) => nameKey(n) === nameKey(c.name))) return this.err(conn, 'name-taken');
        else player.name = c.name;
        return this.touch(room, now);
      }
      case 'settings': {
        if (player.id !== room.hostId) return this.err(conn, 'not-host');
        if (room.state !== 'lobby') return;
        if (msg.track !== undefined && msg.track !== room.track) {
          room.track = msg.track;
          for (const p of room.players) p.ready = false;
        }
        // the bot count; an older page's boolean means fill to 10 (9 bots) or none
        if (msg.bots !== undefined) room.bots = Math.max(0, Math.min(SEATS - 1, Math.trunc(msg.bots) || 0));
        else if (msg.fillBots !== undefined) room.bots = msg.fillBots ? SEATS - 1 : 0;
        room.fillBots = room.bots >= SEATS - 1;
        if (msg.chat !== undefined) this.chat.setTyping(room, msg.chat); // CHAT
        return this.touch(room, now);
      }
      case 'start': return this.onStart(room, player, now);
      case 'chat': return this.chat.text(room, player, msg.text, now); // CHAT
      case 'quick': return this.chat.quick(room, player, msg.q, msg.e, now); // CHAT
      case 'chainTx': { // CHAIN: a signed record or refund to check and relay
        if (!this.chainGame) return conn.send({ t: 'chainAck', id: msg.id, ok: false, reason: 'off' });
        const addr = player.address ?? this.connAddress.get(conn) ?? null;
        this.chainGame.onTx({ address: addr, playerId: player.id, room: room.code, seat: player.seat }, msg, (m) => conn.send(m));
        return;
      }
      // EMOTES: the Heart (an older page's 'love'), Fish Snack and Coin Flip
      case 'love': return this.onEmote(room, player, EMOTE_HEART, now);
      case 'emote': return this.onEmote(room, player, msg.e as EmoteId, now);
      case 'loaded': {
        if (room.state === 'loading' && room.pendingRace?.id === msg.race && player.seat >= 0) {
          player.loaded = true;
          this.maybeBeginRace(room, now);
        }
        return;
      }
      case 'in': {
        const race = room.race;
        if (!race || race.id !== msg.race || player.seat < 0) return;
        player.inputRace = race.id;
        for (const [seq, tick, code] of msg.i) {
          const r = race.submit(player.seat, seq, tick, code, now);
          this.metrics.inputs.inc(1, { result: r });
          if (r === 'drop') conn.send({ t: 'drop', race: race.id, seq });
        }
        return;
      }
      case 'resync': {
        const race = room.race;
        if (!race || race.id !== msg.race || player.seat < 0) return;
        if (now - player.lastResync < 1000) return;
        player.lastResync = now;
        this.metrics.resyncs.inc();
        this.flushRace(room, true);
        conn.send({ t: 'snap', race: race.id, snap: race.snapshot() });
        return;
      }
      case 'report': {
        // one per player per race, from a racer of a race that ran in this room
        if (msg.race < 1 || msg.race > room.raceNo || player.reportedRace >= msg.race) return;
        player.reportedRace = msg.race;
        const m = this.metrics;
        m.clientReports.inc(1, { quality: msg.quality });
        m.clientFpsAvg.observe(msg.fpsAvg);
        m.clientFpsLow.observe(msg.fpsLow1);
        m.clientRtt.observe(msg.rttP50);
        m.clientRttP99.observe(msg.rttP99);
        m.clientRollbacks.observe(msg.rollbacks);
        if (msg.mismatches > 0) m.clientMismatches.inc(msg.mismatches);
        // adaptive-quality aggregates (optional fields; an old client sends none of them)
        const tier = msg.tier ?? msg.quality;
        m.clientTier.inc(1, { tier, src: msg.src ?? 'unknown' });
        m.clientFpsLowByTier.observe(msg.fpsLow1, { tier });
        if (msg.gpu !== undefined) m.clientGpu.inc(1, { gpu: msg.gpu, deep: msg.deep === undefined ? 'unknown' : msg.deep ? 'yes' : 'no' });
        if (msg.hz !== undefined || msg.cap !== undefined) m.clientRefresh.inc(1, { hz: msg.hz === undefined ? 'unknown' : String(msg.hz), cap: String(msg.cap ?? 0) });
        if (msg.rungMax !== undefined) m.clientRungMax.observe(msg.rungMax);
        if (msg.rungP50 !== undefined) m.clientRungP50.observe(msg.rungP50);
        if (msg.scale10 !== undefined) m.clientScale.observe(msg.scale10);
        if (msg.missPct !== undefined) m.clientMissPct.observe(msg.missPct);
        if (msg.probe10 !== undefined) m.clientProbe.observe(msg.probe10);
        if (msg.mem !== undefined) m.clientMem.observe(msg.mem);
        if (msg.cores !== undefined) m.clientCores.observe(msg.cores);
        return;
      }
      default:
        return;
    }
  }

  /** The socket closed (or went silent): keep the slot for the grace period. */
  disconnect(conn: Conn): void {
    // a waiting Quick Race player loses the place (the client queues again when it reconnects)
    if (this.waitList.remove(conn)) this.metrics.mmCancels.inc(1, { phase: 'waitlist' });
    const at = this.byConn.get(conn);
    this.byConn.delete(conn);
    this.connAddress.delete(conn); // CHAIN
    if (!at) return;
    const { room, player } = at;
    if (player.conn !== conn) return;
    const now = this.clock();
    player.conn = null;
    player.droppedAt = now;
    if (room.race && player.seat >= 0 && room.race.state.seals[player.seat]?.trainHeld) room.race.inject(player.seat, 'train-off');
    this.notice(room, 'player-dropped', player.name);
    this.broadcastRoom(room);
    if (room.state === 'loading') this.maybeBeginRace(room, now);
  }

  // ---------------------------------------------------------------- lobby

  private onCreate(conn: Conn, v: number, rawName: string, rawLoadout: unknown, now: number): void {
    if (this.buildMismatch(v, '') === 'version') return this.err(conn, 'version');
    if (!this.createLimit.take(conn.ip, now)) return this.err(conn, 'rate-limited');
    if (this.rooms.size >= this.cfg.maxRooms) return this.err(conn, 'server-full');
    // private rooms use at most part of the cap, so Quick Race always has space
    if (this.privateRooms() >= this.cfg.maxPrivateRooms) {
      this.metrics.roomsPrivateRefused.inc();
      return this.err(conn, 'server-full');
    }
    const c = checkName(rawName);
    if (!c.ok) return this.err(conn, 'bad-name', c.reason);
    const loadout = sanitizeLoadout(rawLoadout, this.identity?.unlocked(this.connAddress.get(conn) ?? null)); // an already signed-in socket keeps its items
    if (!loadout) return this.err(conn, 'bad-loadout');
    this.detach(conn, now);
    let code = newRoomCode();
    while (this.rooms.has(code) || this.tombs.has(code)) code = newRoomCode();
    const player = this.newPlayer(c.name, loadout, conn, 0);
    const room: Room = {
      code, createdAt: now, lastActivity: now, state: 'lobby', track: 'glacier-run', fillBots: true, bots: SEATS - 1, hostId: player.id,
      players: [player], raceNo: 0, results: null, race: null, pendingRace: null, loadDeadline: 0, nextJoin: 1,
      lastPingBroadcast: now, pingsDirty: false, kind: 'private', pub: null,
    };
    this.rooms.set(code, room);
    this.metrics.roomsCreated.inc();
    this.byConn.set(conn, { room, player });
    conn.send({ t: 'joined', you: { id: player.id, token: player.token }, room: this.view(room), resumed: false });
    this.chat.history(room, player); // CHAT
  }

  private onJoin(conn: Conn, v: number, rawCode: string, rawName: string, rawLoadout: unknown, now: number): void {
    if (this.buildMismatch(v, '') === 'version') return this.err(conn, 'version');
    if (!this.joinLimit.take(conn.ip, now)) return this.err(conn, 'rate-limited');
    const code = normalizeRoomCode(rawCode);
    const room = code ? this.findRoom(code) : undefined;
    if (!code || !room) return this.err(conn, this.goneCode(code));
    const c = checkName(rawName);
    if (!c.ok) return this.err(conn, 'bad-name', c.reason);
    const loadout = sanitizeLoadout(rawLoadout, this.identity?.unlocked(this.connAddress.get(conn) ?? null)); // an already signed-in socket keeps its items
    if (!loadout) return this.err(conn, 'bad-loadout');
    const mine = this.byConn.get(conn);
    if (mine?.room === room) return this.err(conn, 'bad-request', 'already in this room');
    if (room.pub) {
      // an invite into a public room works only while it has open seats and has not locked
      if (room.players.length >= MAX_PLAYERS) return this.err(conn, 'room-full');
      if (!joinable(room.pub, room.players.length, now, this.cfg.pub)) return this.err(conn, 'race-in-progress');
      if (this.sameIp(room, conn.ip) >= this.cfg.pub.ipCap) return this.err(conn, 'room-full');
      this.detach(conn, now);
      if (!this.rooms.has(room.code)) return this.err(conn, 'room-closed');
      this.seatPublic(room, conn, c.name, loadout, now, now);
      return;
    }
    if (room.players.length >= MAX_PLAYERS) return this.err(conn, 'room-full');
    if (room.players.some((p) => nameKey(p.name) === nameKey(c.name))) return this.err(conn, 'name-taken');
    this.detach(conn, now);
    const player = this.newPlayer(c.name, loadout, conn, room.nextJoin++);
    room.players.push(player);
    this.byConn.set(conn, { room, player });
    conn.send({ t: 'joined', you: { id: player.id, token: player.token }, room: this.view(room), resumed: false });
    this.chat.history(room, player); // CHAT
    this.notice(room, 'player-joined', player.name, player);
    this.touch(room, now);
  }

  private onResume(conn: Conn, v: number, rawCode: string, token: string, now: number): void {
    if (this.buildMismatch(v, '') === 'version') return this.err(conn, 'version');
    if (!this.joinLimit.take(conn.ip, now)) return this.err(conn, 'rate-limited');
    const code = normalizeRoomCode(rawCode);
    // a public room that merged into another: the resume follows its players there
    const room = code ? this.findRoom(code) : undefined;
    if (!code || !room) return this.err(conn, this.goneCode(code));
    const player = room.players.find((p) => sameToken(p.token, token));
    if (!player) return this.err(conn, 'resume-failed');
    const mine = this.byConn.get(conn);
    if (mine && mine.player !== player) this.detach(conn, now);
    if (player.conn && player.conn !== conn) {
      // the old socket is still registered (a fast reload): it loses the slot
      this.byConn.delete(player.conn);
      player.conn.send({ t: 'closed', reason: 'shutdown' });
    }
    const wasDropped = player.conn === null;
    player.conn = conn;
    player.ip = conn.ip;
    player.droppedAt = null;
    this.byConn.set(conn, { room, player });
    conn.send({ t: 'joined', you: { id: player.id, token: player.token }, room: this.view(room), resumed: true });
    this.chat.history(room, player); // CHAT
    if (wasDropped) this.notice(room, 'player-back', player.name, player);
    this.broadcastRoom(room);
    if (player.seat >= 0) {
      if (room.state === 'loading' && room.pendingRace) {
        player.loaded = false;
        conn.send({ t: 'raceLoad', race: this.raceLoadFor(room, room.pendingRace, player.seat) });
      } else if (room.state === 'racing' && room.race && room.pendingRace) {
        const race = room.race;
        this.flushRace(room, true);
        conn.send({ t: 'raceLoad', race: this.raceLoadFor(room, room.pendingRace, player.seat) });
        conn.send({ t: 'raceStart', race: race.id, startAt: Math.round(race.startAt), now: Math.round(now) });
        conn.send({ t: 'snap', race: race.id, snap: race.snapshot() });
      }
    }
  }

  private onStart(room: Room, player: Player, now: number): void {
    const conn = player.conn;
    if (!conn) return;
    if (player.id !== room.hostId) return this.err(conn, 'not-host');
    if (room.state !== 'lobby') return this.err(conn, 'race-in-progress');
    const racers = room.players.filter((p) => p.conn !== null);
    if (racers.length === 0 || !racers.every((p) => p.ready)) return this.err(conn, 'not-ready');
    this.beginLoading(room, racers, now);
  }

  /**
   * The start handshake: raceLoad to the racers (connected players, in join
   * order), room → loading. Private rooms come here from the host's Start,
   * public rooms from their timer.
   */
  private beginLoading(room: Room, racersIn: Player[], now: number): void {
    room.raceNo++;
    // CHAIN: with a wallet required, or Race on Kaspa on (every race is recorded), every racer needs a
    // deposit above the race gate; the others sit this race out in the lobby ("Deposit to race") and are never removed
    // from the room. A withdrawn deposit is closing at once (deposits.ts gate), so it never seats anyone.
    let racers = racersIn;
    const cg = this.chainGame;
    if (cg && (cg.cfg.walletRequired || cg.cfg.onChain)) {
      racers = [];
      for (const p of racersIn) {
        const g = cg.gate(p.address);
        if (g.ok) racers.push(p);
        else p.conn?.send({ t: 'sitOut', race: room.raceNo, reason: g.reason });
      }
      // a private room where nobody can race: no race (the host's tab asks for the deposit); the room stays as it was
      if (!room.pub && racers.length === 0) {
        room.raceNo--;
        return;
      }
    }
    const humans = racers.length;
    // public rooms fill to 10 (or not) by config; private rooms race humans + the host's bots
    const seats = room.pub ? (room.fillBots ? SEATS : humans) : privateSeats(humans, room.bots);
    const bots: number[] = [];
    for (let s = humans; s < seats; s++) bots.push(s);
    for (const p of room.players) { p.seat = -1; p.loaded = false; }
    racers.forEach((p, i) => { p.seat = i; });
    const info: RaceInfo = {
      id: room.raceNo,
      track: room.track,
      seed: this.seed(),
      seats,
      humans: racers.map((p) => ({ seat: p.seat, id: p.id, name: p.name, loadout: p.loadout })),
      bots,
      you: -1,
      inputDelay: INPUT_DELAY_TICKS,
    };
    room.pendingRace = info;
    room.state = 'loading';
    room.loadDeadline = now + this.cfg.loadTimeoutMs;
    room.results = null;
    // CHAIN: the race's chain id and the room's rung, per seat (paused: this seat does not record)
    const chain = cg?.cfg.onChain ? cg.raceStart(room.code, info.id, racers.map((p) => ({ seat: p.seat, address: p.address })), () => room.race?.state.tick ?? 0) : null;
    room.chainSeats = chain;
    for (const p of racers) {
      const c = chain?.get(p.seat);
      p.conn!.send({ t: 'raceLoad', race: c ? { ...info, you: p.seat, chain: c } : { ...info, you: p.seat } });
    }
    this.touch(room, now);
  }

  /** CHAIN: a resumed racer's `raceLoad` (with the seat's chain info when the race is on chain). */
  private raceLoadFor(room: Room, info: RaceInfo, seat: number): RaceInfo {
    const c = room.chainSeats?.get(seat);
    return c ? { ...info, you: seat, chain: c } : { ...info, you: seat };
  }

  /** All racers loaded (or the deadline passed): start the clock. */
  private maybeBeginRace(room: Room, now: number): void {
    if (room.state !== 'loading' || !room.pendingRace) return;
    const racers = room.players.filter((p) => p.seat >= 0);
    const waiting = racers.some((p) => p.conn !== null && !p.loaded);
    if (waiting && now < room.loadDeadline) return;
    const info = room.pendingRace;
    const startAt = now + this.cfg.startLeadMs;
    room.race = this.makeRace(info.id, { track: info.track, seed: info.seed, seats: info.seats, bots: info.bots }, startAt);
    room.state = 'racing';
    this.metrics.racesStarted.inc(1, { kind: room.kind });
    if (room.pub) {
      room.pub.phase = 'racing';
      const m = this.metrics;
      m.mmHumansPerRace.observe(info.humans.length);
      for (const p of racers) {
        if (p.queuedAt === null) continue;
        m.mmWait.observe((now - p.queuedAt) / 1000);
        p.queuedAt = null;
      }
    }
    this.broadcast(racers, { t: 'raceStart', race: info.id, startAt: Math.round(startAt), now: Math.round(now) });
    this.touch(room, now);
  }

  private endRace(room: Room, now: number): void {
    const race = room.race;
    if (!race || !room.pendingRace) return;
    this.flushRace(room, true);
    this.metrics.racesFinished.inc();
    const results = race.results(race.id, room.pendingRace.humans.map((h) => ({ seat: h.seat, id: h.id, name: h.name, loadout: h.loadout })));
    // IDENTITY: addresses on the rows (Tip) and the leaderboard record, from the server's own results and sim state
    let pbSeats: Set<number> = new Set(); // SHARE
    if (this.identity) {
      // per human: still in the room (a leaver has no player), their network and how many inputs the server applied
      const inputs = new Map<number, number>();
      for (const [, seat] of race.humanLog) inputs.set(seat, (inputs.get(seat) ?? 0) + 1);
      const humans = room.pendingRace.humans.map((h) => {
        const p = room.players.find((x) => x.id === h.id);
        return { seat: h.seat, id: h.id, address: p?.address ?? null, ip: p ? p.ip : null, inputs: inputs.get(h.seat) ?? 0 };
      });
      try { pbSeats = this.identity.raceEnded(results, humans, race.state, room.pub !== null); } catch { /* never let the record stop a race from ending */ }
    }
    // CHAIN: each recording seat's records on Kaspa (information only, never a penalty)
    if (this.chainGame?.cfg.onChain) {
      const ch = this.chainGame.raceEnded(room.code, race.id, race.humanLog);
      for (const row of results.rows) {
        const c = ch.get(row.seat);
        if (c) row.chain = c;
      }
    }
    this.broadcast(room.players.filter((p) => p.seat >= 0), { t: 'raceEnd', race: race.id, results, log: race.humanLog });
    // SHARE: each human's own race card code, from the results and chain figures above (never a client's claim)
    if (this.identity) {
      try {
        const humans = room.pendingRace.humans.map((h) => ({ seat: h.seat, address: room.players.find((x) => x.id === h.id)?.address ?? null }));
        const codes = this.identity.share.raceEnded(results, humans, pbSeats, race.bestCombo);
        for (const h of room.pendingRace.humans) {
          const code = codes.get(h.seat);
          const p = room.players.find((x) => x.id === h.id);
          if (code && p?.conn) p.conn.send({ t: 'shareCode', race: race.id, code });
        }
      } catch { /* a share card never stops a race from ending */ }
    }
    const afk: Player[] = [];
    const pubCfg = this.cfg.pub;
    for (const p of room.players) {
      if (room.pub && p.seat >= 0) {
        // public rooms: a human with no input in `afkRaces` races in a row loses the seat ("Still there?")
        p.idleRaces = p.inputRace === race.id ? 0 : p.idleRaces + 1;
        if (pubCfg.afkRaces > 0 && p.idleRaces >= pubCfg.afkRaces) afk.push(p);
      }
      p.seat = -1;
      p.loaded = false;
      p.ready = room.pub !== null;
      p.vote = null;
      p.startNow = false;
    }
    room.results = results;
    room.race = null;
    room.pendingRace = null;
    room.state = 'lobby';
    if (room.pub) startIntermission(room.pub, room.players.length - afk.length, now, pubCfg);
    this.touch(room, now);
    for (const p of afk) {
      const c = p.conn;
      this.metrics.mmAfkRemoved.inc();
      this.removePlayer(room, p, 'afk', now);
      c?.send({ t: 'cancelled', reason: 'afk' });
    }
  }

  // ---------------------------------------------------------------- emotes

  /**
   * EMOTES: a player's emote goes to everyone in the room (the sender too), from the server time it
   * starts. Only in the lobby (and its podium) or, in a race, once this player has crossed the finish line; never from
   * the countdown to the finish. Back to back: every accepted emote goes out at once (the newest wins on every client);
   * only a flood is dropped, silently (about 3 a second with a small burst per player, net emotes.ts). The Heart
   * goes out as 'love', so older pages still see it; the others as 'emote' (older pages ignore it).
   * CHAIN: with emotes on chain each relayed emote carries the room's emote `seq`, and `chain: 'pending'` when its
   * sender has a deposit that records it (the sender's tab then sends the record; the flood guard above caps those
   * transactions too). Without a deposit the emote goes out exactly as before.
   */
  private onEmote(room: Room, player: Player, e: EmoteId, now: number): void {
    if (!emoteAllowed(room, player)) return;
    if (!this.emoteFlood.take(player.id, now)) return;
    const st = this.chainGame?.stampEmote(room.code, player.address ?? (player.conn ? this.connAddress.get(player.conn) : null) ?? null, e) ?? null;
    const base = e === EMOTE_HEART ? { t: 'love' as const, from: player.id, at: now } : { t: 'emote' as const, from: player.id, e, at: now };
    this.broadcast(room.players, st ? { ...base, ...st } : base);
  }

  // ---------------------------------------------------------------- timers

  /** Run races, flush frames, drop expired players and rooms. Call every few ms. */
  pump(now: number = this.clock()): void {
    for (const room of this.rooms.values()) {
      if (room.state === 'loading') this.maybeBeginRace(room, now);
      if (room.state === 'racing' && room.race) {
        room.lastActivity = now;
        const m = this.metrics;
        const stepped = room.race.advance(now, (late) => {
          m.tickLateMs.observe(late);
          if (late >= 1000 / 60) m.tickSlips.inc();
        });
        if (stepped) m.ticks.inc(stepped);
        this.flushRace(room);
        if (room.race.finished) this.endRace(room, now);
      }
      for (const p of room.players.slice()) {
        if (p.conn === null && p.droppedAt !== null && now - p.droppedAt >= this.cfg.reconnectGraceMs) this.removePlayer(room, p, 'dropped', now);
      }
      if (!this.rooms.has(room.code)) continue;
      if (room.pub) {
        this.pumpPub(room, now);
        if (!this.rooms.has(room.code)) continue;
      }
      if (room.state !== 'racing' && now >= this.expiresAt(room)) {
        this.closeRoom(room, 'expired', now);
        continue;
      }
      // ping-only changes are shown in the lobby; during a race they wait (the race view does not list pings)
      if (room.pingsDirty && room.state === 'lobby' && now - room.lastPingBroadcast >= PING_BROADCAST_MS) this.broadcastRoom(room);
    }
    this.drainWaitList(now);
    if (now - this.lastSweep >= 60_000) {
      this.lastSweep = now;
      this.createLimit.sweep(now);
      this.joinLimit.sweep(now);
      this.dodges.sweep(now);
      this.chat.sweep(now); // CHAT
      for (const [code, t] of this.tombs) if (now - t.at >= this.cfg.tombstoneMs) this.tombs.delete(code);
    }
  }

  /** Close every room (server shutdown). */
  shutdown(): void {
    const now = this.clock();
    for (const e of this.waitList.items.splice(0)) e.conn.send({ t: 'closed', reason: 'shutdown' });
    for (const room of [...this.rooms.values()]) this.closeRoom(room, 'shutdown', now);
  }

  // ---------------------------------------------------------------- identity (IDENTITY)

  /** `auth`: attach (or with '' detach) the socket's Kaspa session; the room sees the Kaspa name on the tag. */
  private onAuth(conn: Conn, token: string, now: number): void {
    const address = token === '' ? null : this.identity?.authOf(token) ?? null;
    if (address) this.connAddress.set(conn, address); // CHAIN
    else this.connAddress.delete(conn);
    const at = this.byConn.get(conn);
    if (at) {
      const { room, player } = at;
      if (address !== (player.address ?? null)) {
        if (address) {
          if (!player.address) player.typedName = player.name;
          player.address = address;
          this.renameFor(room, player, this.signedName(address, player.typedName));
        } else {
          player.address = null;
          this.renameFor(room, player, player.typedName ?? player.name);
        }
        this.touch(room, now);
      }
    }
    conn.send({ t: 'authed', address, name: at?.player.name ?? (address ? this.signedName(address, null) : null) });
  }

  /**
   * CHAIN: switch Race on Kaspa on for this manager: the game sends through these rooms (deposit changes to the
   * address's sockets, chat dots and rung changes to a room) and, with chat on chain, stamps every line.
   */
  attachChain(game: ChainGame): void {
    this.chainGame = game;
    game.host = {
      sendTo: (address, msg) => {
        for (const [conn, a] of this.connAddress) if (a === address) conn.send(msg);
      },
      sendRoom: (code, msg) => {
        const room = this.rooms.get(code);
        if (room) this.broadcast(room.players, msg);
      },
    };
    if (game.chat) {
      this.chat.chainHook = {
        canChat: (_room, player) => game.canChat(player.address ?? (player.conn ? this.connAddress.get(player.conn) : null) ?? null),
        stamp: (room, player, line) => game.stampLine(room.code, line, player.address ?? (player.conn ? this.connAddress.get(player.conn) : null) ?? null),
      };
    }
  }

  /** A name lookup finished: redraw every tag of that address. */
  identityName(address: string, name: string): void {
    const now = this.clock();
    for (const room of this.rooms.values()) {
      let changed = false;
      for (const p of room.players) {
        if (p.address !== address) continue;
        if (this.renameFor(room, p, this.signedName(address, p.typedName, name))) changed = true;
      }
      if (changed) this.touch(room, now);
    }
  }

  /**
   * A signed-in player's tag: their .kas or Kasseal profile name; with neither, the name they typed (the wallet flow's
   * name step says "this is the name others see"), and only without one their short address.
   */
  private signedName(address: string, typed: string | null | undefined, looked: string = this.identity!.shown(address).name): string {
    return looked === shortAddress(address) && typed ? typed : looked;
  }

  private renameFor(room: Room, player: Player, name: string): boolean {
    const next = suffixName(name, room.players.filter((p) => p !== player).map((p) => p.name));
    if (next === player.name) return false;
    player.name = next;
    return true;
  }

  // ---------------------------------------------------------------- helpers

  /**
   * 'version' for another protocol or a page from before the fingerprint (old
   * clients already show "reload" for it); 'outdated' for another sim build.
   */
  private buildMismatch(v: number, fp: string | undefined): ErrorCode | null {
    const ok = this.chainGame ? acceptedVersions(this.chainGame.cfg.walletRequired).includes(v) : v === PROTOCOL_VERSION; // CHAIN: v3
    if (!ok || fp === undefined) return 'version';
    return fp === simFingerprint() ? null : 'outdated';
  }

  private newPlayer(name: string, loadout: Loadout, conn: Conn, joinOrder: number): Player {
    const p = this.newPlayerRecord(name, loadout, conn, joinOrder);
    // CHAIN: a wallet-required player (or one on a Race on Kaspa server, which sends `auth` first) is the
    // signed-in address from the start
    if (this.chainGame?.cfg.walletRequired || this.chainGame?.cfg.onChain) {
      p.address = this.connAddress.get(conn) ?? null;
      if (p.address) p.typedName = name;
    }
    return p;
  }

  private newPlayerRecord(name: string, loadout: Loadout, conn: Conn, joinOrder: number): Player {
    return {
      id: newPlayerId(), token: newToken(), name, loadout, ready: false, ping: null, joinOrder, conn, droppedAt: null,
      seat: -1, loaded: false, lastResync: -Infinity, reportedRace: 0, ip: conn.ip, queuedAt: null, inputRace: 0, idleRaces: 0,
      vote: null, startNow: false,
    };
  }

  /** Take this connection out of whatever room it was in (it is joining another). */
  private detach(conn: Conn, now: number): void {
    const at = this.byConn.get(conn);
    if (at) this.removePlayer(at.room, at.player, 'left', now);
  }

  private removePlayer(room: Room, player: Player, why: 'left' | 'dropped' | 'afk', now: number): void {
    const i = room.players.indexOf(player);
    if (i < 0) return;
    this.emoteFlood.forget(player.id); // EMOTES
    const pub = room.pub;
    if (pub && why === 'left' && pub.phase !== 'racing') {
      this.metrics.mmCancels.inc(1, { phase: pub.phase });
      // leaving after the lock or while loading counts toward the cool-down
      if ((pub.phase === 'locked' || pub.phase === 'loading') && this.dodges.add(player.ip, now)) this.metrics.mmCooldowns.inc();
    }
    room.players.splice(i, 1);
    if (player.conn) this.byConn.delete(player.conn);
    if (room.race && player.seat >= 0 && room.race.state.seals[player.seat]?.trainHeld) room.race.inject(player.seat, 'train-off');
    player.conn = null;
    if (room.players.length === 0) {
      this.closeRoom(room, 'empty', now);
      return;
    }
    if (!pub && room.hostId === player.id) {
      const next = room.players.slice().sort((a, b) => a.joinOrder - b.joinOrder)[0]!;
      room.hostId = next.id;
      this.notice(room, 'host-left', player.name, undefined, next.id);
    } else {
      this.notice(room, 'player-left', player.name);
    }
    if (room.state === 'loading') this.maybeBeginRace(room, now);
    this.touch(room, now);
  }

  private closeRoom(room: Room, reason: CloseReason, now: number): void {
    this.rooms.delete(room.code);
    this.chat.close(room.code); // CHAT: a room's lines go with it
    this.chainGame?.roomClosed(room.code); // CHAIN
    this.metrics.roomsClosed.inc(1, { reason });
    // a public room that locked but never started its race
    if (room.pub && (room.pub.phase === 'locked' || room.pub.phase === 'loading')) this.metrics.mmStartFailed.inc(1, { reason });
    this.tombs.set(room.code, { reason, at: now });
    for (const p of room.players) {
      if (p.conn) {
        this.byConn.delete(p.conn);
        p.conn.send({ t: 'closed', reason });
        p.conn = null;
      }
    }
    room.players = [];
    room.race = null;
  }

  /** An open room by code, following merged public rooms to where their players went. */
  private findRoom(code: string): Room | undefined {
    let c: string | undefined = code;
    for (let hops = 0; c !== undefined && hops < 50; hops++) {
      const r = this.rooms.get(c);
      if (r) return r;
      c = this.tombs.get(c)?.mergedInto;
    }
    return undefined;
  }

  private goneCode(code: string | null): ErrorCode {
    const tomb = code ? this.tombs.get(code) : undefined;
    if (!tomb) return 'room-not-found';
    return tomb.reason === 'expired' ? 'room-expired' : 'room-closed';
  }

  private expiresAt(room: Room): number {
    return Math.min(room.lastActivity + this.cfg.roomIdleMs, room.createdAt + this.cfg.roomMaxAgeMs);
  }

  private touch(room: Room, now: number): void {
    room.lastActivity = now;
    this.broadcastRoom(room);
  }

  private flushRace(room: Room, force = false): void {
    const race = room.race;
    if (!race) return;
    const body = race.flush(force);
    if (!body) return;
    this.broadcast(room.players.filter((p) => p.seat >= 0), { t: 'frames', race: race.id, ...body });
  }

  /** One message to several players, serialised once. */
  private broadcast(players: readonly Player[], msg: ServerMsg): void {
    let text: string | null = null;
    for (const p of players) {
      const c = p.conn;
      if (!c) continue;
      if (c.sendText) c.sendText(text ??= JSON.stringify(msg), msg.t);
      else c.send(msg);
    }
  }

  private notice(room: Room, kind: NoticeKind, name?: string, except?: Player, host?: string): void {
    const msg: ServerMsg = { t: 'notice', kind };
    if (name !== undefined) msg.name = name;
    if (host !== undefined) msg.host = host;
    this.broadcast(room.players.filter((p) => p !== except), msg);
    // CHAT: joins and leaves as system lines (the joiner sees the room's history instead)
    if (kind === 'player-joined') this.chat.sys(room, 'joined', name, except);
    else if (kind === 'player-left' || kind === 'host-left') this.chat.sys(room, 'left', name);
  }

  view(room: Room): RoomView {
    const players: PlayerView[] = room.players.map((p) => ({
      id: p.id,
      name: p.name,
      ready: p.ready,
      ping: p.ping,
      host: p.id === room.hostId,
      connected: p.conn !== null,
      inRace: p.seat >= 0,
      loadout: p.loadout,
      ...(room.pub ? { vote: p.vote, startNow: p.startNow } : {}),
      ...(p.address && this.identity ? { addr: p.address, badges: this.identity.badges(p.address) } : {}), // IDENTITY
    }));
    return {
      code: room.code, state: room.state, track: room.track, fillBots: room.fillBots, ...(room.pub ? {} : { bots: room.bots }), hostId: room.hostId, maxPlayers: MAX_PLAYERS,
      expiresAt: Math.round(this.expiresAt(room)), raceNo: room.raceNo, players, results: room.results,
      kind: room.kind, pub: room.pub ? this.pubView(room, room.pub) : null,
      chat: this.chat.mode(room), // CHAT
      ...(this.chainGame?.chat ? { chainSalt: this.chainGame.saltHex(room.code)! } : {}), // CHAIN: members only
    };
  }

  private pubView(room: Room, pub: PubState): PubView {
    const cfg = this.cfg.pub;
    const now = this.clock();
    const votes = tally(room.players.map((p) => p.vote));
    const waiting = pub.phase === 'filling' || pub.phase === 'intermission';
    const timed = waiting || pub.phase === 'locked';
    return {
      phase: pub.phase,
      now: Math.round(now),
      startAt: timed ? Math.round(pub.startAt) : 0,
      lockAt: timed ? Math.round(lockAt(pub, cfg)) : 0,
      voteUntil: Math.round(voteUntil(pub, cfg)),
      startNowAt: waiting && room.players.length >= Math.max(1, cfg.minHumans) ? Math.round(startNowAt(pub, cfg)) : 0,
      humans: room.players.length,
      seats: MAX_PLAYERS,
      votes,
      nextTrack: pub.votesClosed ? room.track : decideTrack(votes, room.track),
      startNow: room.players.filter((p) => p.startNow).length,
    };
  }

  // ---------------------------------------------------------------- matchmaking

  private privateRooms(): number {
    let n = 0;
    for (const r of this.rooms.values()) if (!r.pub) n++;
    return n;
  }

  private sameIp(room: Room, ip: string): number {
    let n = 0;
    for (const p of room.players) if (p.ip === ip) n++;
    return n;
  }

  /** Quick Race: a seat in the fullest public room that is filling, a new room, or the wait list. */
  private onQueue(conn: Conn, rawName: string, rawLoadout: unknown, now: number): void {
    const waiting = this.waitList.find(conn);
    if (waiting) {
      waiting.sentPos = this.waitList.pos(conn);
      return conn.send({ t: 'queued', pos: waiting.sentPos, online: this.online() });
    }
    // the server opens public rooms itself, so a Quick Race takes a join token, not a create token
    if (!this.joinLimit.take(conn.ip, now)) return this.err(conn, 'rate-limited');
    const left = this.dodges.left(conn.ip, now);
    if (left > 0) {
      this.metrics.mmCooldownRefused.inc();
      return this.err(conn, 'queue-cooldown', String(Math.ceil(left / 1000)));
    }
    const c = checkName(rawName);
    if (!c.ok) return this.err(conn, 'bad-name', c.reason);
    const loadout = sanitizeLoadout(rawLoadout, this.identity?.unlocked(this.connAddress.get(conn) ?? null)); // an already signed-in socket keeps its items
    if (!loadout) return this.err(conn, 'bad-loadout');
    this.detach(conn, now);
    this.metrics.mmQueued.inc();
    const entry: WaitEntry = { conn, name: c.name, loadout, ip: conn.ip, at: now, sentPos: 0 };
    // first come, first served: nobody overtakes the wait list
    if (this.waitList.size === 0 && this.place(entry, now)) return;
    entry.sentPos = this.waitList.push(entry);
    conn.send({ t: 'queued', pos: entry.sentPos, online: this.online() });
  }

  private onCancel(conn: Conn, now: number): void {
    if (this.waitList.remove(conn)) this.metrics.mmCancels.inc(1, { phase: 'waitlist' });
    else {
      const at = this.byConn.get(conn);
      if (at) this.removePlayer(at.room, at.player, 'left', now);
    }
    conn.send({ t: 'cancelled', reason: 'cancel' });
  }

  /** A create/join/resume from a socket on the wait list takes it off the list. */
  private unqueue(conn: Conn): void {
    if (this.waitList.remove(conn)) this.metrics.mmCancels.inc(1, { phase: 'waitlist' });
  }

  private online(): number {
    return this.playerCount + this.waitList.size;
  }

  /** Seat a Quick Race player; false when every room is taken and the cap is reached. */
  private place(e: WaitEntry, now: number): boolean {
    const cfg = this.cfg.pub;
    const cands: { room: Room; pub: PubState; humans: number; sameIp: number }[] = [];
    for (const room of this.rooms.values()) {
      if (room.pub) cands.push({ room, pub: room.pub, humans: room.players.length, sameIp: this.sameIp(room, e.ip) });
    }
    const pick = pickRoom(cands, now, cfg);
    if (pick) {
      this.metrics.mmPlaced.inc(1, { how: pick.pub.phase === 'intermission' ? 'backfill' : 'existing' });
      this.seatPublic(pick.room, e.conn, e.name, e.loadout, now, e.at);
      return true;
    }
    if (this.rooms.size >= this.cfg.maxRooms) return false;
    this.metrics.mmPlaced.inc(1, { how: 'new' });
    this.seatPublic(this.openPublicRoom(now), e.conn, e.name, e.loadout, now, e.at);
    return true;
  }

  private openPublicRoom(now: number): Room {
    let code = newRoomCode();
    while (this.rooms.has(code) || this.tombs.has(code)) code = newRoomCode();
    const track: TrackId = TRACK_IDS[this.pubOpened++ % TRACK_IDS.length]!;
    const room: Room = {
      code, createdAt: now, lastActivity: now, state: 'lobby', track, fillBots: this.cfg.pub.fillBots, bots: 0, hostId: '',
      players: [], raceNo: 0, results: null, race: null, pendingRace: null, loadDeadline: 0, nextJoin: 0,
      lastPingBroadcast: now, pingsDirty: false, kind: 'public', pub: openPub(now, this.cfg.pub),
    };
    this.rooms.set(code, room);
    this.metrics.roomsCreated.inc();
    return room;
  }

  private seatPublic(room: Room, conn: Conn, name: string, loadout: Loadout, now: number, queuedAt: number): void {
    const player = this.newPlayer(suffixName(name, room.players.map((p) => p.name)), loadout, conn, room.nextJoin++);
    player.ready = true;
    player.queuedAt = queuedAt;
    room.players.push(player);
    this.byConn.set(conn, { room, player });
    onHumanJoin(room.pub!, room.players.length, now, this.cfg.pub);
    conn.send({ t: 'joined', you: { id: player.id, token: player.token }, room: this.view(room), resumed: false });
    this.chat.history(room, player); // CHAT
    this.notice(room, 'player-joined', player.name, player);
    this.touch(room, now);
  }

  /** Seat waiting players while there is room (FIFO); tell the rest their place, at most once a second. */
  private drainWaitList(now: number): void {
    const w = this.waitList;
    while (w.size > 0 && this.place(w.items[0]!, now)) w.items.shift();
    if (w.size === 0 || now - this.lastQueueUpdate < this.cfg.pub.queueUpdateMs) return;
    this.lastQueueUpdate = now;
    const online = this.online();
    w.items.forEach((e, i) => {
      if (e.sentPos === i + 1) return;
      e.sentPos = i + 1;
      e.conn.send({ t: 'queued', pos: e.sentPos, online });
    });
  }

  /** A public room's timers: Start now, the vote, the lock, the start. */
  private pumpPub(room: Room, now: number): void {
    const pub = room.pub!;
    const cfg = this.cfg.pub;
    room.lastActivity = now; // public rooms are never idle: their timers count as activity
    let changed = false;
    // a small room between races joins a fuller one (or takes a smaller one in)
    if (pub.phase === 'intermission' && this.tryMerge(room, now) && !this.rooms.has(room.code)) return;
    if (pub.phase === 'filling' || pub.phase === 'intermission') {
      const present = room.players.filter((p) => p.conn !== null);
      if (
        now >= startNowAt(pub, cfg) && present.length >= Math.max(1, cfg.minHumans) && present.every((p) => p.startNow)
        && pub.startAt > now + cfg.startNowMs
      ) {
        onStartNow(pub, now, cfg);
        this.metrics.mmStartNow.inc();
        changed = true;
      }
      if (!pub.votesClosed && now >= voteUntil(pub, cfg)) {
        this.closeVote(room, pub);
        changed = true;
      }
      if (now >= lockAt(pub, cfg)) {
        // a seat whose player is still gone at the lock is freed, so the race carries no ghost
        for (const p of room.players.slice()) if (p.conn === null) this.removePlayer(room, p, 'dropped', now);
        if (!this.rooms.has(room.code)) return;
        if (!pub.votesClosed) this.closeVote(room, pub);
        pub.phase = 'locked';
        changed = true;
      }
    }
    if (pub.phase === 'locked' && now >= pub.startAt) {
      const racers = room.players.filter((p) => p.conn !== null);
      if (racers.length === 0) return this.closeRoom(room, 'empty', now);
      pub.phase = 'loading';
      this.beginLoading(room, racers, now);
      return;
    }
    if (changed) this.broadcastRoom(room);
  }

  /** May this room's humans move now (filling, or between races once the results were on screen)? */
  private movable(room: Room, now: number): boolean {
    const pub = room.pub!;
    return pub.phase === 'filling' || (pub.phase === 'intermission' && now >= pub.phaseAt + this.cfg.pub.mergeDelayMs);
  }

  /**
   * Merge (slow launch demand): a public room with at most
   * `mergeMaxHumans` humans, between races, pairs with the fullest other public
   * room that is still open (before its join cut-off) and can take everyone
   * (10 max, the per-IP cap). The smaller group moves into the larger room
   * (equal: this room moves), as one group. Deterministic: rooms are scanned in
   * opening order. True when a merge happened.
   */
  private tryMerge(room: Room, now: number): boolean {
    const cfg = this.cfg.pub;
    const h = room.players.length;
    if (cfg.mergeMaxHumans <= 0 || h === 0 || h > cfg.mergeMaxHumans) return false;
    if (!this.movable(room, now) || !joinable(room.pub!, h, now, cfg) || now < room.pub!.mergeTryAt) return false;
    room.pub!.mergeTryAt = now + MERGE_RETRY_MS;
    let best: Room | null = null;
    for (const other of this.rooms.values()) {
      const op = other.pub;
      if (other === room || !op) continue;
      const oh = other.players.length;
      if (oh === 0 || oh + h > MAX_PLAYERS || !joinable(op, oh, now, cfg)) continue;
      // the room that moves must be done showing its results
      if (oh < h && !this.movable(other, now)) continue;
      if (!this.ipsFit(room, other)) continue;
      if (!best || oh > best.players.length || (oh === best.players.length && op.startAt < best.pub!.startAt)) best = other;
    }
    if (!best) return false;
    const [from, to] = best.players.length >= h ? [room, best] : [best, room];
    this.moveRoom(from, to, now);
    return true;
  }

  /** Both rooms' humans together stay within the per-IP cap. */
  private ipsFit(a: Room, b: Room): boolean {
    const n = new Map<string, number>();
    for (const p of a.players.concat(b.players)) {
      const c = (n.get(p.ip) ?? 0) + 1;
      if (c > this.cfg.pub.ipCap) return false;
      n.set(p.ip, c);
    }
    return true;
  }

  /** Move every human of `from` (dropped ones too: their resume follows) into `to`, and close `from`. */
  private moveRoom(from: Room, to: Room, now: number): void {
    const cfg = this.cfg.pub;
    const tp = to.pub!;
    const voteOpen = tp.phase === 'intermission' && !tp.votesClosed;
    const movers = from.players.slice().sort((a, b) => a.joinOrder - b.joinOrder);
    from.players = [];
    for (const p of movers) {
      p.name = suffixName(p.name, to.players.map((x) => x.name));
      p.joinOrder = to.nextJoin++;
      p.seat = -1;
      p.loaded = false;
      p.ready = true;
      p.startNow = false;
      p.inputRace = 0; // race ids are per room
      if (!voteOpen) p.vote = null;
      to.players.push(p);
      if (p.conn) this.byConn.set(p.conn, { room: to, player: p });
      onHumanJoin(tp, to.players.length, now, cfg);
    }
    this.chat.merge(from, to, movers); // CHAT: the moved group keeps its lines
    this.closeRoom(from, 'merged', now);
    this.tombs.get(from.code)!.mergedInto = to.code;
    this.metrics.mmMerges.inc();
    this.metrics.mmMergedPlayers.inc(movers.length);
    const view = this.view(to);
    for (const p of movers) {
      p.conn?.send({ t: 'joined', you: { id: p.id, token: p.token }, room: view, resumed: false, merged: true });
      this.chat.history(to, p, 'merged'); // CHAT
    }
    this.touch(to, now);
  }

  private closeVote(room: Room, pub: PubState): void {
    room.track = decideTrack(tally(room.players.map((p) => p.vote)), room.track);
    pub.votesClosed = true;
  }

  private broadcastRoom(room: Room): void {
    if (!this.rooms.has(room.code)) return;
    room.pingsDirty = false;
    room.lastPingBroadcast = this.clock();
    this.broadcast(room.players, { t: 'room', room: this.view(room) });
  }

  private err(conn: Conn, code: ErrorCode, msg?: string): void {
    conn.send(msg === undefined ? { t: 'error', code } : { t: 'error', code, msg });
  }
}

/**
 * EMOTES: where a player may emote. In the lobby (a seat-less player while the room is between races; a public room in
 * its filling or intermission phase), or in a running race once this player has crossed the finish line.
 */
export function emoteAllowed(room: Room, player: Player): boolean {
  if (player.seat < 0) {
    if (room.pub) return room.pub.phase === 'filling' || room.pub.phase === 'intermission';
    return room.state === 'lobby';
  }
  if (room.state !== 'racing' || !room.race) return false;
  return (room.race.state.seals[player.seat]?.finishTick ?? -1) >= 0;
}
