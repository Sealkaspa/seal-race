/**
 * The room/lobby state as a zustand store (`useNet`) plus the actions (`net`).
 * The LOBBY UI reads `useNet` and calls `net.*`; it never touches the socket.
 *
 * One WebSocket per tab (connection.ts). A networked race is handed to the
 * existing Scene by installing a runner factory and bumping the UI store's
 * raceKey, so the 3-D scene, HUD and effects run it like an offline race.
 */
import { emitEmote } from '../lobby/emotes'; // EMOTES
import { create } from 'zustand';
import { setRaceShare } from '../share/store';
import {
  ACTION_CODES, MAX_PLAYERS, NAME_REASON_TEXT, simFingerprint, PROTOCOL_VERSION, RollbackCore, netConfig, sanitizeLoadout,
} from '@kasseal/seal-race-net';
import type {
  ClientMsg, ErrorCode, Loadout, NameReason, NoticeKind, PlayerView, PubView, PublicStats, RaceChainWire, RaceInfo, RaceResults, ReportMsg, RoomView,
  ServerMsg, WireInput,
} from '@kasseal/seal-race-net';
import { Connection } from './connection';
import { inviteUrlFor, loadResume, roomCodeFromUrl, saveName, saveResume, setRoomInUrl, statsUrl } from './config';
import { NetRaceRunner } from './netRunner';
import { bindChat, clearChat, onChatMessage, setChatRoom } from './chat'; // CHAT
import { chainHooks, feedInputs } from '../chain/hooks'; // RACE ON KASPA: null unless the on-chain switch is on
import { reportFields as qualityReportFields } from '../render/quality/auto';
import { replayCheck } from '../game/replayCheck';
import { setPlayerSeat, setRunnerFactory } from '../game/loop';
import { initialHud, trackNameOf, useUi } from '../store';
import { COUNTDOWN_TICKS, TICK_HZ } from '../game/sim';
import type { InputEvent, TrackId } from '../game/sim';

export type NetStatus = 'offline' | 'connecting' | 'online' | 'reconnecting';
export type NetView = 'none' | 'lobby' | 'race';
/**
 * 'afk': a public room took you out after races with no input ("Still there?").
 * 'merged': between races the server moved your whole public room into a fuller one.
 */
export type NetNoticeKind = NoticeKind | 'closed' | 'connection-lost' | 'afk' | 'merged';

/**
 * A public room's matchmaking state (room.pub) with its times converted to this
 * page's clock: every `*Ms` field is a `Date.now()` ms value (0 = none).
 */
export interface NetPubView extends PubView {
  /** Date.now() ms when the race starts loading (the banner countdown runs to it). */
  startsAtMs: number;
  /** Date.now() ms of the lock: no more joins, the big 5-4-3-2-1 runs from here to startsAtMs. */
  lockAtMs: number;
  /** Date.now() ms when the track vote closes, or 0 when no vote is open. */
  voteUntilMs: number;
  /** Date.now() ms from which "Start now" may be pressed, or 0 when it is not offered. */
  startNowAtMs: number;
  myVote: TrackId | null;
  myStartNow: boolean;
}

export interface NetRaceView {
  id: number;
  /** Date.now() ms of GO (end of the server-synced 3-2-1), null until the server fixed the start. */
  goAt: number | null;
  track: TrackId;
  seats: number;
  you: number;
  bots: number[];
  humans: RaceInfo['humans'];
}

export interface NetState {
  status: NetStatus;
  view: NetView;
  room: RoomView | null;
  me: { id: string; name: string } | null;
  isHost: boolean;
  myPlayer: PlayerView | null;
  inviteUrl: string | null;
  canStart: boolean;
  results: RaceResults | null;
  error: { code: ErrorCode | 'connection'; text: string } | null;
  notice: { kind: NetNoticeKind; text: string; id: number } | null;
  pingMs: number | null;
  race: NetRaceView | null;
  /**
   * Quick Race: non-null from net.quickRace() until a seat is found (`joined`,
   * the room then has kind 'public'). `pos` 0 = asking the server; >0 = the
   * server is full and this is the place in its wait list. `online` = players on the server.
   */
  queued: { pos: number; online: number } | null;
  /** Public rooms only (room.kind === 'public'): the matchmaking state in local time. Null otherwise. */
  pub: NetPubView | null;
  /** GET /stats while net.watchStats(true) is on ("23 racing now · 4 rooms"); null until the first answer. */
  stats: PublicStats | null;
}

/** User-facing text per error code. */
export const ERROR_TEXT: Readonly<Record<ErrorCode | 'connection', string>> = {
  version: 'A new version of Seal Race is out. Reload to play.',
  outdated: 'A new version of Seal Race is out. Reload to play.',
  'bad-request': 'Something went wrong. Try again.',
  'rate-limited': 'Too many tries. Wait a minute and try again.',
  'room-not-found': 'That room does not exist. Check the link.',
  'room-closed': 'That room has closed.',
  'room-expired': 'That room expired.',
  'room-full': `That room is full (${MAX_PLAYERS} seals).`,
  'race-in-progress': 'A race is already running.',
  'bad-name': 'That name cannot be used.',
  'name-taken': 'Someone in this room already has that name.',
  'bad-loadout': 'That look is not available.',
  'not-host': 'Only the host can do that.',
  'not-ready': 'Everyone has to be ready first.',
  'not-in-room': 'You are not in a room.',
  'resume-failed': 'Your place in the room was lost. Join again from the link.',
  'server-full': 'The game server is full. Try again soon.',
  'queue-cooldown': 'You left a few races just before the start. Quick Race opens again in a minute.',
  'not-public': 'That only works in a public race.',
  'signin-required': 'Connect your wallet to race.',
  connection: 'Cannot reach the game server.',
};

export const useNet = create<NetState>(() => ({
  status: 'offline',
  view: 'none',
  room: null,
  me: null,
  isHost: false,
  myPlayer: null,
  inviteUrl: null,
  canStart: false,
  results: null,
  error: null,
  notice: null,
  pingMs: null,
  race: null,
  queued: null,
  pub: null,
  stats: null,
}));

/**
 * Lobby hand-off: when a race loads, the scene is built at once (so the start
 * handshake is not delayed), but the UI store's screen switches to 'race' only
 * after `delayMs` (the lobby plays its own 3-2-1 / hop-off meanwhile). Mutable:
 * the lobby sets it. 0 = switch at once.
 */
export const netLaunch = {
  delayMs: 0,
  /**
   * When true, building the race scene does not tell the server "loaded"; the
   * lobby calls net.reportLoaded() once the scene has really drawn. The server
   * still starts after its load timeout (15 s) if a racer never reports.
   */
  deferLoaded: false,
};
let launchTimer: ReturnType<typeof setTimeout> | undefined;

/** After a race the room view waits this long (finish celebrations) before showing the lobby. */
const RESULTS_HOLD_MS = 4_000;

// ------------------------------------------------------------------ session

interface RaceSession {
  /** WebSocket RTT samples during the race (ms), for the end-of-race report. */
  rtts: number[];
  info: RaceInfo;
  core: RollbackCore;
  startAt: number | null;
  runner: NetRaceRunner | null;
  loadedSent: boolean;
  ended: boolean;
}

let race: RaceSession | null = null;
let myToken: string | null = null;
let noticeId = 0;
let holdTimer: ReturnType<typeof setTimeout> | undefined;
/** What to send once the socket is open (create/join), replaced by the latest request. */
let pendingEntry: (() => void) | null = null;
/** A resume is in flight: a room error answers it, so the stale room is dropped. */
let resuming = false;
/** The last `joined` was a resume: a race that loads now is already under way (no lobby hand-off delay). */
let joinedResumed = false;
/** The Quick Race request while waiting for a seat: sent again if the socket reconnects before one is found. */
let queueMsg: ClientMsg | null = null;
/** After a merge: keep showing our own last results until the new room runs its next race (its raceNo then). */
let keepResultsFor: number | null = null;

const conn = new Connection({
  onOpen: () => {
    useNet.setState({ status: 'online' });
    const room = useNet.getState().room;
    if (room && myToken) {
      sendResume(room.code, myToken);
      resendInputs();
    } else if (pendingEntry) { const p = pendingEntry; pendingEntry = null; p(); }
    // a reconnect while waiting for a Quick Race seat: the server forgot the place, ask again
    else if (queueMsg) conn.send(queueMsg);
  },
  onStatus: (status) => useNet.setState({ status }),
  onMessage: (m) => onMessage(m),
  onPing: (ms) => {
    useNet.setState({ pingMs: ms });
    if (race && !race.ended && race.startAt !== null && race.rtts.length < 2000) race.rtts.push(ms);
  },
  onGiveUp: () => {
    // the server cannot be reached for longer than the reconnect grace
    if (useNet.getState().room || useNet.getState().queued) {
      leaveLocally();
      setNotice('connection-lost', 'Lost the connection to the game server.');
    }
  },
});

// CHAT: the chat sends on this socket and knows who "me" is
bindChat((m) => conn.send(m), () => useNet.getState().me?.id ?? null, () => useNet.getState().room?.code ?? null);

/**
 * A reconnect during a race: presses made while the socket was down were never sent (and the old socket may have
 * lost some in flight). Send the recent unconfirmed ones again right after `resume` on the same socket, so they
 * reach the server before any new press; the core drops older ones (see RollbackCore.resendAfterReconnect).
 */
function resendInputs(): void {
  const r = race;
  if (!r || r.ended || r.startAt === null) return;
  const present = Math.floor(((conn.serverNow() - r.startAt) * TICK_HZ) / 1000);
  const out = r.core.resendAfterReconnect(present);
  if (out.length) conn.send({ t: 'in', race: r.info.id, i: out });
}

function sendResume(room: string, token: string): void {
  resuming = true;
  conn.send({ t: 'resume', v: protoV(), fp: simFingerprint(), room, token });
}

function setNotice(kind: NetNoticeKind, text: string): void {
  useNet.setState({ notice: { kind, text, id: ++noticeId } });
}

function setError(code: ErrorCode | 'connection', detail?: string): void {
  let text = ERROR_TEXT[code];
  if (code === 'bad-name' && detail && detail in NAME_REASON_TEXT) text = NAME_REASON_TEXT[detail as NameReason];
  if (code === 'queue-cooldown' && detail && /^\d+$/.test(detail)) {
    text = `You left a few races just before the start. Quick Race opens again in ${detail} s.`;
  }
  useNet.setState({ error: { code, text } });
}

function applyRoom(room: RoomView): void {
  const s = useNet.getState();
  const meId = s.me?.id ?? null;
  const myPlayer = room.players.find((p) => p.id === meId) ?? null;
  const isHost = meId !== null && room.hostId === meId;
  const present = room.players.filter((p) => p.connected);
  const canStart = isHost && room.state === 'lobby' && present.length > 0 && present.every((p) => p.ready);
  let view = s.view;
  if (view === 'none') view = race && !race.ended ? 'race' : 'lobby';
  useNet.setState({
    room,
    myPlayer,
    isHost,
    canStart,
    view,
    results: keepResultsFor !== null && room.raceNo === keepResultsFor ? s.results : (room.results ?? s.results),
    inviteUrl: inviteUrlFor(room.code),
    me: myPlayer && s.me ? { id: s.me.id, name: myPlayer.name } : s.me,
    pub: room.kind === 'public' && room.pub ? localPub(room.pub, myPlayer, s.pingMs) : null,
  });
  setChatRoom(room.chat ?? null, isHost, room.kind !== 'public'); // CHAT
}

/** Server time of the last public-room view and when (performance.now()) it arrived: the clock before the first pong. */
let lastView: { server: number; at: number } | null = null;

/**
 * The game server's clock now (ms, the clock of every server time in the
 * protocol: `room.pub.startAt`, `lockAt`, `voteUntil`, `startNowAt`). A server
 * time `t` is `Date.now() + (t - serverNow())` on this page.
 */
export function serverNow(): number {
  if (conn.synced() || !lastView) return conn.serverNow();
  return lastView.server + (performance.now() - lastView.at);
}

/**
 * Server times → this page's clock. The view carries the server time it was
 * made at (`now`); it arrived about half a round trip later.
 */
function localPub(p: PubView, me: PlayerView | null, pingMs: number | null): NetPubView {
  lastView = { server: p.now + (pingMs ?? 0) / 2, at: performance.now() };
  const base = Date.now() - (pingMs ?? 0) / 2;
  const local = (t: number) => (t > 0 ? Math.round(base + (t - p.now)) : 0);
  return {
    ...p,
    startsAtMs: local(p.startAt),
    lockAtMs: local(p.lockAt),
    voteUntilMs: local(p.voteUntil),
    startNowAtMs: local(p.startNowAt),
    myVote: me?.vote ?? null,
    myStartNow: me?.startNow ?? false,
  };
}

function leaveLocally(): void {
  endRaceSession();
  myToken = null;
  saveResume(null);
  setRoomInUrl(null);
  clearTimeout(holdTimer);
  pendingEntry = null;
  resuming = false;
  queueMsg = null;
  keepResultsFor = null;
  clearChat(); // CHAT
  conn.disconnect();
  useNet.setState({
    room: null, me: null, isHost: false, myPlayer: null, inviteUrl: null, canStart: false, view: 'none', race: null, queued: null, pub: null,
  });
}

function endRaceSession(): void {
  clearTimeout(launchTimer);
  setRunnerFactory(null);
  race = null;
}

/**
 * The server's race does not fit this page's sim (a snapshot for another track
 * layout, an unknown track): the builds differ. Stop the networked race, keep the
 * room (a reload resumes it on the new build) and ask for a reload. No exception.
 */
function requireUpdate(): void {
  if (useUi.getState().updateRequired) return;
  endRaceSession();
  pendingEntry = null;
  conn.disconnect();
  useUi.setState({ updateRequired: true });
}

function guarded(fn: () => void): void {
  try {
    fn();
  } catch {
    requireUpdate();
  }
}

// IDENTITY: the Kaspa play session rides on the socket (sent after every `joined`); identity/store.ts hears `authed`
let netAuth: string | null = null;
let onAuthed: ((m: Extract<ServerMsg, { t: 'authed' }>) => void) | null = null;
export function setNetAuth(token: string | null, listener?: (m: Extract<ServerMsg, { t: 'authed' }>) => void): void {
  netAuth = token;
  if (listener) onAuthed = listener;
  if (useNet.getState().room) conn.send({ t: 'auth', token: token ?? '' });
}

/** RACE ON KASPA: the protocol version this page speaks (v3 when the server's chain is on; otherwise as before). */
const protoV = (): number => chainHooks?.protocol?.().v ?? PROTOCOL_VERSION;

/** RACE ON KASPA: a chain message to the server (a record or a chat line's transaction) on this tab's socket. */
export function sendNet(m: ClientMsg): boolean {
  if (!conn.isOpen()) return false;
  conn.send(m);
  return true;
}

function onMessage(m: ServerMsg): void {
  switch (m.t) {
    // RACE ON KASPA (v3): the relay's answers, landings, the ladder, the deposit
    case 'chainAck': case 'chainLanded': case 'chainCadence': case 'deposit': case 'sitOut':
      chainHooks?.serverMsg?.(m);
      break;
    case 'authed': onAuthed?.(m); break; // IDENTITY
    case 'joined': {
      resuming = false;
      queueMsg = null;
      useNet.setState({ queued: null });
      // a merge keeps our results (the new room's own last race is someone else's)
      keepResultsFor = m.merged ? m.room.raceNo : m.resumed ? keepResultsFor : null;
      joinedResumed = m.resumed;
      myToken = m.you.token;
      saveResume({ room: m.room.code, token: m.you.token });
      setRoomInUrl(m.room.code);
      const me = m.room.players.find((p) => p.id === m.you.id);
      if (me) saveName(me.name);
      useNet.setState({ me: { id: m.you.id, name: me?.name ?? '' }, error: null });
      if (netAuth) conn.send({ t: 'auth', token: netAuth }); // IDENTITY
      applyRoom(m.room);
      if (!m.resumed && !race) useNet.setState({ view: 'lobby' });
      if (m.merged) setNotice('merged', 'Moving you to a bigger room…');
      break;
    }
    case 'room':
      applyRoom(m.room);
      break;
    case 'queued':
      // the server is at its room cap: a place in its wait list
      if (queueMsg) useNet.setState({ queued: { pos: m.pos, online: m.online } });
      break;
    case 'cancelled':
      leaveLocally();
      if (m.reason === 'afk') setNotice('afk', 'Still there? You were taken out of the race room after two races without a key press.');
      break;
    case 'notice': {
      const room = useNet.getState().room;
      const who = m.name ?? 'A player';
      if (m.kind === 'host-left') {
        const next = room?.players.find((p) => p.id === m.host);
        const meNext = m.host === useNet.getState().me?.id;
        setNotice('host-left', `${who} (host) left. ${meNext ? 'You are' : `${next?.name ?? 'Someone else'} is`} the host now.`);
      } else if (m.kind === 'player-joined') setNotice(m.kind, `${who} joined.`);
      else if (m.kind === 'player-left') setNotice(m.kind, `${who} left.`);
      else if (m.kind === 'player-dropped') setNotice(m.kind, `${who} lost connection. Their slot is kept for 20 s.`);
      else if (m.kind === 'player-back') setNotice(m.kind, `${who} is back.`);
      break;
    }
    case 'closed': {
      const text = m.reason === 'expired' ? 'The room expired after 30 minutes without activity.' : m.reason === 'empty' ? 'The room closed.' : 'The room was closed.';
      leaveLocally();
      setNotice('closed', text);
      break;
    }
    case 'error':
      if (queueMsg && !useNet.getState().room) {
        // a Quick Race refused (cool-down, rate limit, bad name …): stop asking
        queueMsg = null;
        useNet.setState({ queued: null });
      }
      if (m.code === 'outdated' || m.code === 'version') {
        // this page and the server run different builds: only a reload helps
        requireUpdate();
        setError(m.code, m.msg);
        break;
      }
      if (resuming && (m.code === 'resume-failed' || m.code === 'room-not-found' || m.code === 'room-closed' || m.code === 'room-expired')) {
        // the slot or the room is gone: drop the stale resume state
        resuming = false;
        leaveLocally();
      }
      setError(m.code, m.msg);
      break;
    case 'raceLoad':
      guarded(() => onRaceLoad(m.race));
      break;
    case 'raceStart':
      if (race && race.info.id === m.race) {
        race.startAt = m.startAt;
        const goServer = m.startAt + (COUNTDOWN_TICKS * 1000) / TICK_HZ;
        const goAt = Math.round(Date.now() + (goServer - conn.serverNow()));
        const rv = useNet.getState().race;
        if (rv && rv.id === m.race) useNet.setState({ race: { ...rv, goAt } });
        chainHooks?.raceStart(m.race, goAt);
      }
      break;
    case 'frames':
      if (race && race.info.id === m.race) { const r = race; guarded(() => r.core.frames(m.upTo, m.f, m.h)); }
      break;
    case 'drop':
      if (race && race.info.id === m.race) race.core.drop(m.seq);
      break;
    case 'snap':
      if (race && race.info.id === m.race) { const r = race; guarded(() => r.core.restore(m.snap)); }
      break;
    case 'raceEnd':
      onRaceEnd(m.race, m.results, m.log);
      break;
    case 'shareCode': // SHARE: this racer's own race card
      setRaceShare(m.race, m.code);
      break;
    // CHAT
    case 'chatMsg':
    case 'chatHistory':
    case 'chatRefused':
      onChatMessage(m);
      break;
    // EMOTES: the Heart (as 'love', also from older servers without `at`), Fish Snack and Coin Flip
    // RACE ON KASPA: after it plays, your own goes to the chain module for its record (never the other way round)
    case 'love':
      emitEmote(m.from, 0, m.at ?? null);
      chainHooks?.emote?.(m.from, 0, m.seq, m.chain === 'pending', m.from === useNet.getState().me?.id, useNet.getState().room?.code ?? null);
      break;
    case 'emote':
      emitEmote(m.from, m.e, m.at);
      chainHooks?.emote?.(m.from, m.e, m.seq, m.chain === 'pending', m.from === useNet.getState().me?.id, useNet.getState().room?.code ?? null);
      break;
    default:
      break;
  }
}

/**
 * RACE ON KASPA: the race in progress (not ended), for a chain module that starts after its `raceLoad` went by (a
 * reload mid-race: the server's raceLoad comes ~300 ms after the socket opens, before the chain module is ready).
 */
export function liveRace(): { id: number; you: number; chain?: RaceChainWire; goAt: number | null } | null {
  if (!race || race.ended) return null;
  const rv = useNet.getState().race;
  return { id: race.info.id, you: race.info.you, ...(race.info.chain ? { chain: race.info.chain } : {}), goAt: rv && rv.id === race.info.id ? rv.goAt : null };
}

function onRaceLoad(info: RaceInfo): void {
  clearTimeout(holdTimer);
  if (race && race.info.id === info.id && !race.ended) {
    // same race after a reconnect: keep the scene, the snapshot will follow
    if (race.runner && (race.loadedSent || !netLaunch.deferLoaded)) conn.send({ t: 'loaded', race: info.id });
    return;
  }
  const core = new RollbackCore(netConfig(info), info.bots, info.you);
  const session: RaceSession = { rtts: [], info, core, startAt: null, runner: null, loadedSent: false, ended: false };
  race = session;
  chainHooks?.raceLoad(info.id, info.you, useNet.getState().room?.code ?? null, info.chain);
  setPlayerSeat(info.you);
  setRunnerFactory(() => {
    if (race !== session) throw new Error('stale race');
    setPlayerSeat(info.you);
    const r = new NetRaceRunner(info, core, link(session));
    session.runner = r;
    if (!netLaunch.deferLoaded) sendLoaded(session);
    return r;
  });
  useNet.setState({
    view: 'race',
    race: { id: info.id, goAt: null, track: info.track, seats: info.seats, you: info.you, bots: info.bots, humans: info.humans },
  });
  const ui = useUi.getState();
  useUi.setState({
    track: info.track,
    seed: info.seed,
    raceKey: ui.raceKey + 1,
    hud: { ...initialHud, trackName: trackNameOf(info.track), total: info.seats },
    results: [],
    flash: null,
    menuOpen: false,
  });
  clearTimeout(launchTimer);
  const show = () => { if (race === session && !session.ended) useUi.setState({ screen: 'race', menuOpen: false }); };
  const delay = joinedResumed ? 0 : netLaunch.delayMs;
  joinedResumed = false;
  if (delay > 0) launchTimer = setTimeout(show, delay);
  else show();
}

function onRaceEnd(id: number, results: RaceResults, log: [number, number, number][]): void {
  const session = race;
  if (session && session.info.id === id) {
    session.ended = true;
    chainHooks?.raceEnd(id);
    sendReport(session);
    setRunnerFactory(null);
    // replay check: the human log + bots must reproduce the server's final hash. The race's only replay
    // (the scene skips its own for a networked race), in a worker: 30–900 ms of main thread otherwise
    const humans: InputEvent[] = log.map(([tick, seat, code]) => ({ tick, seat, action: ACTION_CODES[code] ?? 'left' }));
    void replayCheck({ kind: 'net', config: session.core.config, bots: session.info.bots, humans, wantLog: true }).then((re) => {
      if (re.hash !== results.finishHash) console.warn(`[seal-race] replay check failed: ${re.hash} != ${results.finishHash}`);
      session.runner?.finishWith(results.finishHash, re.log ?? []);
      if (typeof window !== 'undefined' && window.__sealRace) window.__sealRace = { ...window.__sealRace, hash: results.finishHash, replayHash: re.hash };
    });
  }
  useNet.setState({ results });
  clearTimeout(holdTimer);
  holdTimer = setTimeout(() => net.backToLobby(), RESULTS_HOLD_MS);
}

/** One small report per race: how the race ran on this machine (fps, RTT, rollbacks, quality). */
function sendReport(session: RaceSession): void {
  const runner = session.runner;
  if (!runner || session.info.you < 0) return;
  const ft = runner.frameMs.filter((x) => x > 0 && x < 1000);
  if (ft.length < 30) return;
  const sum = ft.reduce((a, b) => a + b, 0);
  const sorted = ft.slice().sort((a, b) => a - b);
  const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))]!;
  const rt = session.rtts.slice().sort((a, b) => a - b);
  const q = (p: number) => (rt.length ? Math.round(rt[Math.min(rt.length - 1, Math.floor(rt.length * p))]!) : 0);
  const quality = useUi.getState().quality;
  conn.send({
    t: 'report',
    race: session.info.id,
    fpsAvg: Math.round((ft.length * 1000) / sum),
    fpsLow1: Math.round(1000 / p99),
    rttP50: q(0.5),
    rttP99: q(0.99),
    rollbacks: session.core.rollbacks,
    mismatches: session.core.mismatches,
    corrections: runner.smoother.smoothed + runner.smoother.snapped,
    // the server took only high | medium until its update: ultra counts as high, low as medium
    quality: quality === 'low' || quality === 'medium' ? 'medium' : 'high',
    dpr10: Math.round((typeof devicePixelRatio === 'number' ? devicePixelRatio : 1) * 10),
    // aggregate-only quality fields (tier, who chose it, GPU family, refresh bucket, ladder depth)
    tier: quality,
    ...(qualityReportFields() as Partial<ReportMsg>),
  });
}

function sendLoaded(session: RaceSession): void {
  if (session.loadedSent || session.ended) return;
  session.loadedSent = true;
  conn.send({ t: 'loaded', race: session.info.id });
}

function link(session: RaceSession) {
  return {
    serverNow: () => conn.serverNow(),
    startAt: () => session.startAt,
    leadTicks: () => conn.leadTicks(),
    sendInputs: (id: number, inputs: WireInput[]) => { conn.send({ t: 'in', race: id, i: inputs }); feedInputs(id, inputs); },
    requestResync: (id: number) => conn.send({ t: 'resync', race: id }),
  };
}

function needRoom(): boolean {
  if (useNet.getState().room) return true;
  setError('not-in-room');
  return false;
}

function enter(send: () => void): void {
  useNet.setState({ error: null });
  // RACE ON KASPA: a wallet-required server takes `queue` / `create` / `join` only from a signed-in socket
  const go = () => { if (netAuth && chainHooks?.protocol?.().authFirst) conn.send({ t: 'auth', token: netAuth }); send(); };
  if (conn.isOpen()) go();
  else {
    pendingEntry = go;
    conn.connect();
  }
}

const STATS_POLL_MS = 10_000;
let statsTimer: ReturnType<typeof setInterval> | undefined;

async function fetchStats(): Promise<void> {
  try {
    const r = await fetch(statsUrl(), { cache: 'no-store' });
    if (!r.ok) return;
    const v = (await r.json()) as Partial<PublicStats>;
    const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);
    useNet.setState({ stats: { online: n(v.online), racing: n(v.racing), publicRooms: n(v.publicRooms), filling: n(v.filling) } });
  } catch {
    /* the menu just shows no count */
  }
}

// ------------------------------------------------------------------ actions

export const net = {
  /** Create a private room (you are host). Call when the player enters the lobby. */
  createRoom(name: string, loadout?: Partial<Loadout>): void {
    saveName(name);
    enter(() => conn.send(loadout ? { t: 'create', v: protoV(), fp: simFingerprint(), name, loadout } : { t: 'create', v: protoV(), fp: simFingerprint(), name }));
  },
  /** Join a room by its code (from the invite link). */
  joinRoom(code: string, name: string, loadout?: Partial<Loadout>): void {
    saveName(name);
    enter(() => conn.send(loadout ? { t: 'join', v: protoV(), fp: simFingerprint(), room: code, name, loadout } : { t: 'join', v: protoV(), fp: simFingerprint(), room: code, name }));
  },
  /** Resume the room in this tab's URL (done automatically on page load). */
  resume(): void {
    const r = loadResume();
    if (!r || r.room !== roomCodeFromUrl()) return;
    enter(() => sendResume(r.room, r.token));
  },
  leaveRoom(): void {
    if (useNet.getState().room) conn.send({ t: 'leave' });
    else if (useNet.getState().queued) conn.send({ t: 'cancel' });
    leaveLocally();
  },
  /**
   * Quick Race: the server seats you in the fullest public room that is
   * filling (or opens one). Answer: `room` with kind 'public' (the "match
   * found"), or `queued.pos` > 0 while the server is full, or `error`.
   * Leaves the current room, if any.
   */
  quickRace(name: string, loadout?: Partial<Loadout>): void {
    saveName(name);
    const msg: ClientMsg = loadout ? { t: 'queue', v: protoV(), fp: simFingerprint(), name, loadout } : { t: 'queue', v: protoV(), fp: simFingerprint(), name };
    queueMsg = msg;
    useNet.setState({ queued: { pos: 0, online: useNet.getState().stats?.online ?? 0 } });
    enter(() => conn.send(msg));
  },
  /** Leave the wait list or the public room (back to the menu). Same as leaveRoom in a private room. */
  cancel(): void {
    const s = useNet.getState();
    if (s.room || s.queued) conn.send({ t: 'cancel' });
    leaveLocally();
  },
  /** Public room, between races: vote the next track (one vote per player; it can change until voteUntilMs). */
  vote(track: TrackId): void {
    if (needRoom()) conn.send({ t: 'vote', track });
  },
  /** Public room: "Start now" (from pub.startNowAtMs on). When every player in the room pressed it, the race starts in 3 s. */
  startNow(on = true): void {
    if (needRoom()) conn.send({ t: 'startNow', on });
  },
  /** Poll GET /stats every 10 s into useNet.stats while on (the menu is open). */
  watchStats(on: boolean): void {
    clearInterval(statsTimer);
    statsTimer = undefined;
    if (!on) return;
    void fetchStats();
    statsTimer = setInterval(() => void fetchStats(), STATS_POLL_MS);
  },
  setReady(ready: boolean): void {
    if (needRoom()) conn.send({ t: 'ready', ready });
  },
  setLoadout(loadout: Partial<Loadout>): void {
    if (!sanitizeLoadout(loadout)) { setError('bad-loadout'); return; }
    if (needRoom()) conn.send({ t: 'loadout', loadout });
  },
  /** The lobby heart throw (lobby/love.ts does the cooldown and the lobby check). */
  love(): void {
    if (useNet.getState().room) conn.send({ t: 'love' });
  },
  /** EMOTES: the picker's emote (lobby/emotes.ts does the place and one-at-a-time checks). */
  emote(e: number): void {
    if (useNet.getState().room) conn.send({ t: 'emote', e });
  },
  setName(name: string): void {
    if (needRoom()) conn.send({ t: 'name', name });
  },
  setTrack(track: TrackId): void {
    if (needRoom()) conn.send({ t: 'settings', track });
  },
  setFillBots(fillBots: boolean): void {
    if (needRoom()) conn.send({ t: 'settings', fillBots });
  },
  /** LOBBY (bot count): private rooms, host: how many test bots race, 0..SEATS-1. */
  setBots(bots: number): void {
    if (needRoom()) conn.send({ t: 'settings', bots });
  },
  startRace(): void {
    if (needRoom()) conn.send({ t: 'start' });
  },
  /**
   * The race scene is ready (with netLaunch.deferLoaded): tell the server, so
   * the clock starts once every racer has drawn. Safe to call more than once.
   */
  reportLoaded(): void {
    if (race && race.runner) sendLoaded(race);
  },
  /** Show the lobby now instead of after the post-race hold. */
  backToLobby(): void {
    clearTimeout(holdTimer);
    if (race?.ended) endRaceSession();
    if (useNet.getState().room) useNet.setState({ view: 'lobby' });
  },
  clearError(): void {
    useNet.setState({ error: null });
  },
};

// A reload inside a room comes back to it without asking for a name again.
if (typeof window !== 'undefined') {
  const r = loadResume();
  const code = roomCodeFromUrl();
  if (r && code && r.room === code) net.resume();
  (window as unknown as { __sealNet?: unknown }).__sealNet = {
    net,
    state: () => useNet.getState(),
    race: () => (race?.runner ? race.runner.debug() : null),
  };
}
