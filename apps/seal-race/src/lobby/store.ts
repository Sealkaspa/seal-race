/**
 * Lobby store (zustand): the shared lobby snapshot from the backend plus the
 * lobby's own UI state (invite panel, name prompt, settings, the post-race
 * view, the Play menu). Screens: the title's "Enter lobby" calls enterLobby();
 * the race's results call backToLobby().
 *
 * The game opens on the Play menu over the 3-D lobby (MATCHMAKING_PLAN 2.1):
 * Quick Race (a public room from the server's matchmaker), Create private
 * room, Join with code, Practice offline. `?room=CODE` skips it and joins;
 * `?menu=0` (or `?autopilot=1`, for test scripts) skips it and opens a private
 * room as before. Leave → back to the menu.
 *
 * Backends (lobby/backend.ts): a room shared through the browser (stand-in
 * for the room server) when possible, else an offline lobby with test bots.
 * `?offline=1` forces the offline lobby (as if the server were unreachable).
 */
import { create } from 'zustand';
import { initialHud, trackNameOf, useUi } from '../store';
import type { ResultRow, TrackId } from '../store';
import { LocalRoom, OfflineRoom } from './backend';
import { NetRoomBackend, loadNet, netAvailable, netModule } from './netBackend';
import { raceHold } from './loading';
import { offlineRace } from '../game/loop';
import type { Intent, LobbyBackend } from './backend';
import { BODY_COLORS, DEFAULT_LOADOUT, PICKABLE_COLORS, cleanName, nameOk } from './types';
import type { LobbyError, LobbyPlayer, LobbyResult, LobbySnapshot, Loadout } from './types';
import { parseRoomCode } from './matchmaking';
import { DEFAULT_BOTS, raceSeats } from './bots';
import type { ServerStats } from './matchmaking';
import { chainHooks } from '../chain/hooks'; // RACE ON KASPA: the deposit card before a race (switch off: null)
import { FLAGS } from '../chain/flags'; // wallet required (switch off: today's lobby)

/** What the lobby shows locally (the shared phase is in the snapshot). */
export type LobbyView = 'lobby' | 'launch' | 'post';

export interface LobbyState extends LobbySnapshot {
  backend: LobbyBackend['kind'] | null;
  canInvite: boolean;
  view: LobbyView;
  /** Ask for a display name before creating ('host') or joining ('join') a room. */
  nameAsk: { mode: 'host' | 'join'; code: string | null } | null;
  inviteOpen: boolean;
  settingsOpen: boolean;
  /** Short toast text ("Copied!"), cleared by a timer. */
  toast: { text: string; id: number } | null;
  /** The local player's loadout (persisted; sent to the room). */
  myLoadout: Loadout;
  /** Results of the race just run (local), shown in the post-race lobby. */
  myResults: ResultRow[] | null;
  /** The Play menu is up (not in a room). */
  menu: boolean;
  /** Quick Race pressed, no seat yet. */
  searching: boolean;
  /** On the server's wait list (every room busy): position, players online. */
  queuePos: number | null;
  queueOnline: number | null;
  /** Removed from a public room for sitting out two races. */
  stillThere: boolean;
  /** "N racing now" (GET /stats while the menu is open). */
  stats: ServerStats | null;
  /** Date.now() when a merge moved you to a bigger public room (the "Moving you…" moment), 0 = none. */
  movedAt: number;
  /** The server's own words for the error (the cool-down's seconds left), if any. */
  errorText: string | null;
  /** What the player last chose in the menu (Try again on an error card). */
  lastChoice: 'quick' | 'create' | 'join' | null;
}

const NAME_KEY = 'sealRace.name';
const LOADOUT_KEY = 'sealRace.loadout';

function savedName(): string {
  try { return cleanName(localStorage.getItem(NAME_KEY) ?? ''); } catch { return ''; }
}
function savedLoadout(): Loadout {
  try {
    const raw = localStorage.getItem(LOADOUT_KEY);
    if (raw) {
      const l: Loadout = { ...DEFAULT_LOADOUT, ...(JSON.parse(raw) as Partial<Loadout>) };
      // only three free colours for now; an older save of another free colour goes back to teal (shop colours stay)
      if (BODY_COLORS.some((c) => c.id === l.bodyColor) && !PICKABLE_COLORS.includes(l.bodyColor)) l.bodyColor = DEFAULT_LOADOUT.bodyColor;
      return l;
    }
  } catch { /* none */ }
  return { ...DEFAULT_LOADOUT };
}

/** ?room=CODE in the address: open straight into that lobby. */
export function roomFromUrl(): string | null {
  if (typeof location === 'undefined') return null;
  const c = new URLSearchParams(location.search).get('room');
  return c && /^[A-Z0-9]{4,12}$/i.test(c) ? c.toUpperCase() : null;
}
const query = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
const forceOffline = query.get('offline') === '1';
/** Test scripts: no Play menu; the lobby opens a private room as before (`?menu=0`, or the autopilot test mode unless `?menu=1`). */
const skipMenu = query.get('menu') === '0' || (query.get('autopilot') === '1' && query.get('menu') !== '1');

const empty: LobbySnapshot = {
  status: 'closed', code: null, inviteUrl: null, youId: '', hostId: '', players: [], track: 'glacier-run', fillBots: true, bots: DEFAULT_BOTS,
  phase: 'lobby', countdownAt: 0, seed: 0, error: null, lastResults: null, kind: 'private', pub: null,
};
/** The menu's own "room": just you on the centre pedestal. */
const MENU_ID = 'me';
function menuPlayers(): LobbyPlayer[] {
  return [{ id: MENU_ID, name: savedName() || 'You', slot: 0, ready: false, host: false, ping: null, loadout: { ...useLobby.getState().myLoadout } }];
}

export const useLobby = create<LobbyState>(() => ({
  ...empty,
  backend: null,
  canInvite: false,
  view: 'lobby',
  nameAsk: null,
  inviteOpen: false,
  settingsOpen: false,
  toast: null,
  myLoadout: savedLoadout(),
  myResults: null,
  menu: false,
  searching: false,
  queuePos: null,
  queueOnline: null,
  stillThere: false,
  stats: null,
  errorText: null,
  lastChoice: null,
  movedAt: 0,
}));

let backend: LobbyBackend | null = null;

function onState(s: LobbySnapshot): void {
  const prev = useLobby.getState();
  // the room's snapshot carries no results; keep the ones this window brought back from the race
  useLobby.setState({
    ...s, kind: s.kind ?? 'private', pub: s.pub ?? null,
    lastResults: s.lastResults ?? prev.lastResults, error: prev.error && s.status !== 'closed' ? null : prev.error,
    // in a room: the menu, the search and the wait list are done
    menu: false, searching: false, queuePos: null, queueOnline: null,
  });
  // keep the race track in step with the lobby's choice (the title remembers it too)
  const ui = useUi.getState();
  if (ui.screen === 'lobby' && ui.track !== s.track) useUi.setState({ track: s.track });
}

function onError(e: LobbyError, text?: string): void {
  // creating a room and the server can't be reached: open the offline lobby instead (bots, no invites)
  if (e === 'unreachable' && creating) { creating = false; offlineLobby(); showToast("Can't reach the room server: offline lobby", 3200); return; }
  creating = false;
  useLobby.setState({ error: e, errorText: text ?? null, status: 'closed', searching: false, queuePos: null });
  backend = null;
}

/** How long the "Moving you to a bigger room…" card shows. */
export const MOVE_SHOW_MS = 2800;
let movedTimer: ReturnType<typeof setTimeout> | undefined;

/** True while a room is being created (an unreachable server then falls back to offline). */
let creating = false;

const events = {
  state: (s: LobbySnapshot) => { if (s.status === 'open') creating = false; onState(s); },
  error: onError,
  notice: (text: string) => showToast(text, 2600),
  backFromRace: (results: LobbyResult[]) => returnFromRace(results),
  queued: (pos: number | null, online: number | null) => {
    if (pos === null) useLobby.setState({ queuePos: null, queueOnline: null });
    else useLobby.setState({ queuePos: pos, queueOnline: online, searching: false });
  },
  closed: (text: string | null) => {
    backend = null;
    openMenu();
    showToast(text ?? 'The room closed.', 3200);
  },
  moved: () => {
    // a new room: its pedestals fill with the arrivals; the old room's podium and post card go
    useLobby.setState({ movedAt: Date.now(), view: 'lobby', lastResults: null, myResults: null, inviteOpen: false });
    clearTimeout(movedTimer);
    movedTimer = setTimeout(() => useLobby.setState({ movedAt: 0 }), MOVE_SHOW_MS);
  },
  stillThere: () => {
    backend = null;
    openMenu();
    useLobby.setState({ stillThere: true });
  },
};

async function resumedRoom(code: string): Promise<NetRoomBackend | null> {
  if (forceOffline || !netAvailable()) return null;
  const m = await loadNet();
  if (!m) return null;
  for (let i = 0; i < 15; i++) {
    const r = m.useNet.getState().room;
    if (r && r.code.toUpperCase() === code) return new NetRoomBackend(m, events);
    if (m.useNet.getState().status === 'offline' && i > 3) break;
    await new Promise((ok) => setTimeout(ok, 100));
  }
  return null;
}

/** Server rooms when the net layer is in the build; else a room shared by this browser's windows; ?offline=1 forces offline. */
async function makeBackend(): Promise<LobbyBackend> {
  // with a wallet required there is no offline or same-browser stand-in: every race is a server race
  if (FLAGS.walletRequired) {
    const m = forceOffline ? null : await loadNet();
    if (m) return new NetRoomBackend(m, events);
  }
  if (forceOffline) return new OfflineRoom(events);
  if (netAvailable()) {
    const m = await loadNet();
    if (m) return new NetRoomBackend(m, events);
  }
  return LocalRoom.supported() ? new LocalRoom(events) : new OfflineRoom(events);
}

function send(it: Intent): void {
  backend?.send(it);
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function showToast(text: string, ms = 1400): void {
  const id = Date.now();
  useLobby.setState({ toast: { text, id } });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { if (useLobby.getState().toast?.id === id) useLobby.setState({ toast: null }); }, ms);
}

// ------------------------------------------------------------------ actions

/** Title → lobby. With ?room=CODE it asks for a name and joins; else it hosts (asking for a name the first time). */
/** An enterLobby() is under way (React's dev double-mount must not open two rooms). */
let entering = false;

export function enterLobby(): void {
  if (entering) return;
  const code = roomFromUrl();
  useUi.setState({ screen: 'lobby', menuOpen: false });
  useLobby.setState({ view: 'lobby', error: null, inviteOpen: false, settingsOpen: false, myResults: null });
  if (backend) return;
  entering = true;
  const name = savedName();
  if (code) {
    // a reload inside a room: the net layer resumes it by itself (token in this tab); else ask for a name
    void resumedRoom(code).then((b) => {
      entering = false;
      if (b) { backend = b; useLobby.setState({ backend: b.kind, canInvite: true, status: 'connecting' }); b.adopt(); }
      else useLobby.setState({ nameAsk: { mode: 'join', code } });
    });
    return;
  }
  entering = false;
  if (!nameOk(name)) { openMenu(); useLobby.setState({ nameAsk: { mode: 'host', code: null } }); return; }
  if (skipMenu) { hostLobby(name); return; }
  openMenu();
}

/** The name prompt's answer (first visit, or "change name" from the menu). */
export function submitName(name: string): void {
  saveName(name);
  useLobby.setState({ nameAsk: null });
  if (skipMenu && !backend) { hostLobby(name); return; }
  if (!backend) { if (useLobby.getState().menu) useLobby.setState({ players: menuPlayers() }); else openMenu(); }
  else send({ op: 'name', value: cleanName(name) });
}

/** The Play menu over the 3-D lobby: out of any room, your seal alone on the centre pedestal. */
export function openMenu(): void {
  entering = false;
  creating = false;
  backend?.leave();
  backend = null;
  const keep = useLobby.getState();
  useLobby.setState({
    ...empty, players: menuPlayers(), youId: MENU_ID,
    backend: null, canInvite: false, view: 'lobby', nameAsk: null, inviteOpen: false, settingsOpen: false,
    myResults: null, lastResults: null, error: null,
    menu: true, searching: false, queuePos: null, queueOnline: null, stillThere: false, stats: keep.stats, movedAt: 0,
  });
  // drop ?room= so a reload opens the menu, not the room just left
  if (roomFromUrl() && typeof history !== 'undefined') history.replaceState(null, '', location.pathname);
  useUi.setState({ screen: 'lobby', menuOpen: false });
}

/** Quick Race: the server places you in the fullest public room that is filling (or a new one). */
export function quickRace(): void {
  if (chainHooks?.beforePlay({ kind: 'quick' })) return;
  const name = savedName();
  if (!nameOk(name)) { useLobby.setState({ nameAsk: { mode: 'host', code: null } }); return; }
  backend?.leave();
  backend = null;
  creating = false;
  useLobby.setState({ searching: true, queuePos: null, error: null, stillThere: false, lastChoice: 'quick' });
  void (forceOffline ? Promise.resolve(null) : loadNet()).then((m) => {
    if (!useLobby.getState().searching || backend) return; // cancelled meanwhile
    if (!m) { onError('unreachable'); return; }
    const b = new NetRoomBackend(m, events);
    if (!b.queue(name, useLobby.getState().myLoadout)) {
      // this server build has no matchmaking yet: a private room instead, so the button never hangs
      useLobby.setState({ searching: false });
      showToast('Quick Race is not on this server yet: opened a private room', 3600);
      hostLobby(name);
      return;
    }
    backend = b;
    useLobby.setState({ backend: 'net', canInvite: true });
  });
}

/** Cancel the search / leave the wait list: back to the menu. */
export function cancelQuickRace(): void {
  if (backend instanceof NetRoomBackend) backend.cancel();
  backend = null;
  openMenu();
}

/** Join with code: a bare code or a pasted invite link. False if it is not a code. */
export function joinWithCode(input: string): boolean {
  const code = parseRoomCode(input);
  if (!code) return false;
  if (chainHooks?.beforePlay({ kind: 'join', code })) return true;
  const name = savedName();
  useLobby.setState({ lastChoice: 'join' });
  if (!nameOk(name)) { useLobby.setState({ nameAsk: { mode: 'join', code } }); return true; }
  joinLobby(code, name);
  return true;
}

/** Create private room (today's room with an invite link; you host). */
export function createPrivateRoom(): void {
  if (chainHooks?.beforePlay({ kind: 'create' })) return;
  const name = savedName();
  useLobby.setState({ lastChoice: 'create' });
  if (!nameOk(name)) { useLobby.setState({ nameAsk: { mode: 'host', code: null } }); return; }
  hostLobby(name);
}

/** Try the last menu choice again (error cards). */
export function retryLastChoice(): void {
  const c = useLobby.getState().lastChoice;
  useLobby.setState({ error: null });
  if (c === 'quick') quickRace();
  else if (c === 'create') createPrivateRoom();
  else openMenu();
}

// ---- "N racing now": GET /stats through the net layer while the menu is open
let statsUnsub: (() => void) | null = null;
let statsWanted = false;
export function watchStats(on: boolean): void {
  statsWanted = on;
  if (!on) {
    statsUnsub?.();
    statsUnsub = null;
    netModule()?.net.watchStats?.(false);
    return;
  }
  if (forceOffline || !netAvailable()) return;
  void loadNet().then((m) => {
    if (!m || !statsWanted || statsUnsub || typeof m.net.watchStats !== 'function') return;
    m.net.watchStats(true);
    const take = () => { const st = m.useNet.getState().stats; if (st) useLobby.setState({ stats: st }); };
    take();
    statsUnsub = m.useNet.subscribe((st, prev) => { if (st.stats !== prev.stats) take(); });
  });
}

export function hostLobby(name: string): void {
  saveName(name);
  backend?.leave();
  backend = null;
  useLobby.setState({ nameAsk: null, error: null, view: 'lobby', status: 'connecting', menu: false, searching: false, queuePos: null });
  creating = true;
  entering = true;
  void makeBackend().then((b) => {
    entering = false;
    if (useUi.getState().screen !== 'lobby' || backend) return;
    if (FLAGS.walletRequired && b.kind !== 'net') { onError('unreachable'); return; } // server races only
    backend = b;
    useLobby.setState({ backend: b.kind, canInvite: b.canInvite });
    b.create(name, useLobby.getState().myLoadout, useUi.getState().track);
  });
}

/** Solo practice lobby with test bots (also the fallback when the server cannot be reached). */
export function offlineLobby(): void {
  if (FLAGS.walletRequired) { openMenu(); return; } // no practice without a wallet
  backend?.leave();
  const name = savedName() || 'Seal';
  backend = new OfflineRoom(events);
  useLobby.setState({ backend: 'offline', canInvite: false, nameAsk: null, error: null, view: 'lobby', menu: false, searching: false, queuePos: null, stillThere: false });
  backend.create(name, useLobby.getState().myLoadout, useUi.getState().track);
}

export function joinLobby(code: string, name: string): void {
  saveName(name);
  backend?.leave();
  backend = null;
  creating = false;
  useLobby.setState({ nameAsk: null, error: null, view: 'lobby', status: 'connecting', code, menu: false, searching: false, queuePos: null });
  void makeBackend().then((b) => {
    if (b.kind === 'offline') { onError('unreachable'); return; }
    backend = b;
    useLobby.setState({ backend: b.kind, canInvite: b.canInvite });
    b.join(code, name, useLobby.getState().myLoadout);
  });
}

function saveName(name: string): void {
  try { localStorage.setItem(NAME_KEY, cleanName(name)); } catch { /* private mode */ }
}

/**
 * Leave the room: back to the Play menu (MATCHMAKING_PLAN 2.1). With `?menu=0`
 * (test scripts) a fresh private room opens instead, as before.
 */
export function leaveLobby(): void {
  if (!skipMenu) { openMenu(); return; }
  entering = false;
  backend?.leave();
  backend = null;
  useLobby.setState({ ...empty, backend: null, canInvite: false, view: 'lobby', nameAsk: null, inviteOpen: false, settingsOpen: false, myResults: null, lastResults: null, error: null });
  // drop ?room= so a reload opens a fresh room, not the one just left
  if (roomFromUrl() && typeof history !== 'undefined') history.replaceState(null, '', location.pathname);
  useUi.setState({ screen: 'lobby', menuOpen: false });
  enterLobby();
}

export const setReady = (value: boolean) => { if (!value || !roomGate()) send({ op: 'ready', value }); };
export const setLobbyTrack = (value: TrackId) => send({ op: 'track', value });
export const setFillBots = (value: boolean) => send({ op: 'fillBots', value });
/** Private rooms / offline: the host sets how many test bots race (0..free seats). */
export const setBotCount = (value: number) => send({ op: 'bots', value });
/** In a room, starting (or saying ready) without a deposit that can race opens the deposit card first. */
const roomGate = (): boolean => !!chainHooks?.beforePlay({ kind: 'room' });
export const startRace = () => { if (!roomGate()) send({ op: 'start' }); };
/** Public rooms: vote the next track (between races). */
export const voteTrack = (value: TrackId) => send({ op: 'vote', value });
/** Public rooms: Start now (every human in the room must press it). */
export const pressStartNow = (value: boolean) => { if (!value || !roomGate()) send({ op: 'startNow', value }); };

export function setMyLoadout(p: Partial<Loadout>): void {
  const l = { ...useLobby.getState().myLoadout, ...p };
  useLobby.setState({ myLoadout: l });
  // the menu's own seal takes the colour at once (no room to send it to)
  if (!backend && useLobby.getState().menu) useLobby.setState({ players: menuPlayers() });
  try { localStorage.setItem(LOADOUT_KEY, JSON.stringify(l)); } catch { /* private mode */ }
  send({ op: 'loadout', value: l });
}

export function renameMe(name: string): void {
  if (!nameOk(name)) return;
  saveName(name);
  send({ op: 'name', value: cleanName(name) });
}

/** The lobby's GO moment: the scene has played the hop-off and swoop; mount the race. */
export function launchRace(): void {
  const l = useLobby.getState();
  const ui = useUi.getState();
  useLobby.setState({ view: 'launch' });
  // the room server's race: the net layer has set the track, seed and runner; just show it
  if (backend?.kind === 'net') { useUi.setState({ screen: 'race', menuOpen: false }); return; }
  // offline: the sim waits behind the loading screen; it races you + the bots the host picked (not always 10)
  raceHold.on = true;
  const humans = l.players.filter((p) => !p.bot).length;
  offlineRace.seats = raceSeats(humans, l.bots);
  useUi.setState({
    track: l.track,
    seed: l.seed,
    raceKey: ui.raceKey + 1,
    hud: { ...initialHud, trackName: trackNameOf(l.track), total: offlineRace.seats },
    results: [],
    flash: null,
    screen: 'race',
    menuOpen: false,
  });
}

/** Results → the same lobby, with the winner on the gold pedestal. */
export function backToLobby(): void {
  const ui = useUi.getState();
  const l = useLobby.getState();
  if (!backend) { enterLobby(); return; }
  if (backend.kind === 'net') { backend.send({ op: 'returned' }); return; }
  const me = l.players.find((p) => p.id === l.youId);
  returnFromRace(ui.results.map((r) => ({
    place: r.place,
    name: r.isPlayer ? (me?.name ?? 'You') : r.name,
    playerId: r.isPlayer ? l.youId : null,
    timeS: r.timeS,
    dnf: r.dnf ?? r.timeS === null,
  })));
}

function returnFromRace(results: LobbyResult[]): void {
  const rows = useUi.getState().results;
  useLobby.setState({ view: results.length ? 'post' : 'lobby', myResults: rows.length ? rows : null, lastResults: results, inviteOpen: false, settingsOpen: false });
  useUi.setState({ screen: 'lobby', menuOpen: false });
  if (backend?.kind !== 'net') {
    send({ op: 'returned' });
    send({ op: 'ready', value: false });
  }
}

// ------------------------------------------------------------------ selectors

export function me(s: LobbyState): LobbyPlayer | undefined {
  return s.players.find((p) => p.id === s.youId);
}
export function isHost(s: LobbyState): boolean {
  return !!s.youId && s.youId === s.hostId;
}
export function allReady(s: LobbyState): boolean {
  return s.players.length > 0 && s.players.every((p) => p.ready || p.id === s.hostId);
}

/** Every player's pedestal as drawn locally (lobby/spots.ts). */
export { drawSlots } from './spots';
