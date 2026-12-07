/**
 * Lobby backends: where the shared lobby state lives.
 *
 *  - OfflineRoom: a local lobby with no server (solo practice). The host
 *    picks how many test bots race (lobby/bots.ts); invites are off.
 *  - LocalRoom: a room shared between windows of the same browser over a
 *    BroadcastChannel. The host's window is authoritative: it applies every
 *    intent and broadcasts the whole snapshot (on change and once a second).
 *    It stands in for the room server until the net layer is connected, and
 *    has the same shape: create / join / intents / snapshots / errors.
 *
 * A server backend implements the same LobbyBackend interface; the store
 * (lobby/store.ts) does not care which one it talks to.
 */
import type { TrackId } from '../store';
import { DEFAULT_LOADOUT, LOBBY_SIZE } from './types';
import { DEFAULT_BOTS, MAX_BOTS, withBots } from './bots';
import type { LobbyError, LobbyPlayer, LobbySnapshot, Loadout } from './types';

export type Intent =
  | { op: 'ready'; value: boolean }
  | { op: 'track'; value: TrackId }
  | { op: 'fillBots'; value: boolean }
  /** The host's bot count, 0..9 (lobby/bots.ts). */
  | { op: 'bots'; value: number }
  | { op: 'loadout'; value: Loadout }
  | { op: 'name'; value: string }
  | { op: 'ping'; value: number }
  | { op: 'start' }
  | { op: 'returned' }
  // public rooms (the room server only; the local backends ignore them)
  | { op: 'vote'; value: TrackId }
  | { op: 'startNow'; value: boolean };

export interface BackendEvents {
  /** A new snapshot of the shared state (always complete). */
  state(s: LobbySnapshot): void;
  /** Join refused, room closed, host left, server unreachable (with the server's own text, if any). */
  error(e: LobbyError, text?: string): void;
  /** Round-trip time to the host (ms). */
  ping?(ms: number): void;
}

export interface LobbyBackend {
  readonly kind: 'offline' | 'local' | 'net';
  /** Can friends be invited (a link that others can open)? */
  readonly canInvite: boolean;
  create(name: string, loadout: Loadout, track: TrackId): void;
  join(code: string, name: string, loadout: Loadout): void;
  send(intent: Intent): void;
  leave(): void;
}

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function newRoomCode(): string {
  let s = '';
  const a = new Uint32Array(6);
  crypto.getRandomValues(a);
  for (const v of a) s += CODE_CHARS[v % CODE_CHARS.length];
  return s;
}
export function newId(): string {
  const a = new Uint32Array(2);
  crypto.getRandomValues(a);
  return a[0]!.toString(36) + a[1]!.toString(36);
}
function newSeed(): number {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0]! & 0x7fffffff;
}

/** The invite link for a room code (the game's own address with ?room=CODE). */
export function inviteUrlFor(code: string): string {
  const base = typeof location !== 'undefined' ? `${location.origin}${location.pathname}` : 'https://seal-race.example/';
  return `${base}?room=${code}`;
}


/**
 * Lobby wait (ms) from Start to the hop-off. 0: the only 3-2-1 is the race's
 * own, after the loading screen.
 */
export const COUNTDOWN_MS = 0;

/** Shared host logic: applies intents to a snapshot. */
abstract class HostLogic {
  protected snap: LobbySnapshot | null = null;
  protected ev: BackendEvents;
  constructor(ev: BackendEvents) { this.ev = ev; }

  protected base(youId: string, name: string, loadout: Loadout, track: TrackId, code: string | null, status: LobbySnapshot['status']): LobbySnapshot {
    return {
      status, code, inviteUrl: code ? inviteUrlFor(code) : null, youId, hostId: youId,
      players: [{ id: youId, name, slot: 0, ready: false, host: true, ping: null, loadout: { ...loadout } }],
      track, fillBots: true, bots: DEFAULT_BOTS, phase: 'lobby', countdownAt: 0, seed: newSeed(), error: null, lastResults: null,
    };
  }

  /** Stand the host's bots on the pedestals after the humans (the ones that fit). */
  protected syncBots(): void {
    const s = this.snap;
    if (s) s.players = withBots(s.players, s.bots);
  }

  /** Apply one intent from player `id`; returns true if the snapshot changed. */
  protected apply(id: string, it: Intent): boolean {
    const s = this.snap;
    if (!s) return false;
    const p = s.players.find((x) => x.id === id);
    if (!p) return false;
    const isHost = id === s.hostId;
    switch (it.op) {
      case 'ready': p.ready = it.value; return true;
      case 'name': p.name = it.value; return true;
      case 'ping': if (p.ping === it.value) return false; p.ping = it.value; return true;
      case 'loadout': p.loadout = { ...DEFAULT_LOADOUT, ...it.value }; return true;
      case 'track': if (!isHost || s.phase === 'countdown') return false; s.track = it.value; return true;
      case 'fillBots': if (!isHost) return false; s.bots = it.value ? MAX_BOTS : 0; s.fillBots = it.value; this.syncBots(); return true;
      case 'bots': {
        if (!isHost || s.phase === 'countdown') return false;
        s.bots = Math.max(0, Math.min(MAX_BOTS, Math.trunc(it.value)));
        s.fillBots = s.bots >= MAX_BOTS;
        this.syncBots();
        return true;
      }
      case 'start': {
        if (!isHost || s.phase === 'countdown') return false;
        if (!s.players.every((x) => x.ready || x.id === s.hostId)) return false;
        p.ready = true;
        s.phase = 'countdown';
        s.countdownAt = Date.now() + COUNTDOWN_MS;
        s.seed = newSeed();
        return true;
      }
      case 'vote': case 'startNow': return false;
      case 'returned': {
        // the host is back from the race: the room is a lobby again
        if (isHost && s.phase !== 'lobby') { s.phase = 'lobby'; for (const x of s.players) x.ready = x.bot ?? false; return true; }
        return false;
      }
    }
  }

  protected tick(): void {
    const s = this.snap;
    if (s && s.phase === 'countdown' && Date.now() >= s.countdownAt) { s.phase = 'race'; this.publish(); }
  }

  protected abstract publish(): void;
}

/** Solo practice: no server, test bots on the other pedestals. */
export class OfflineRoom extends HostLogic implements LobbyBackend {
  readonly kind = 'offline' as const;
  readonly canInvite = false;
  private timer: ReturnType<typeof setInterval> | undefined;

  create(name: string, loadout: Loadout, track: TrackId): void {
    const id = newId();
    const s = this.base(id, name, loadout, track, null, 'offline');
    this.snap = s;
    this.syncBots();
    this.timer = setInterval(() => this.tick(), 100);
    this.publish();
  }
  join(): void { this.ev.error('unreachable'); }
  send(it: Intent): void { if (this.snap && this.apply(this.snap.youId, it)) this.publish(); }
  leave(): void { clearInterval(this.timer); this.snap = null; }
  protected publish(): void { if (this.snap) this.ev.state(structuredClone(this.snap)); }
}

type Msg =
  | { t: 'hello'; id: string; name: string; loadout: Loadout }
  | { t: 'welcome'; to: string }
  | { t: 'refuse'; to: string; why: LobbyError }
  | { t: 'state'; snap: LobbySnapshot }
  | { t: 'intent'; id: string; it: Intent }
  | { t: 'bye'; id: string }
  | { t: 'closed' }
  | { t: 'ping'; id: string; at: number }
  | { t: 'pong'; to: string; at: number }
  | { t: 'probe'; id: string }
  | { t: 'probe-ack'; to: string };

/**
 * A room shared by windows of one browser (BroadcastChannel). Stands in for
 * the room server: the same messages, errors and host-authoritative state.
 */
export class LocalRoom extends HostLogic implements LobbyBackend {
  readonly kind = 'local' as const;
  readonly canInvite = true;
  private ch: BroadcastChannel | null = null;
  private me = '';
  private host = false;
  private timers: ReturnType<typeof setInterval>[] = [];
  private lastState = 0;
  private joined = false;
  private onUnload = () => this.leave();

  static supported(): boolean {
    return typeof BroadcastChannel !== 'undefined';
  }

  private open(code: string): BroadcastChannel {
    const ch = new BroadcastChannel(`seal-race-room-${code}`);
    ch.onmessage = (e: MessageEvent<Msg>) => this.onMsg(e.data);
    this.ch = ch;
    window.addEventListener('pagehide', this.onUnload);
    return ch;
  }

  create(name: string, loadout: Loadout, track: TrackId): void {
    this.host = true;
    this.me = newId();
    const code = newRoomCode();
    this.snap = this.base(this.me, name, loadout, track, code, 'open');
    this.open(code);
    this.timers.push(setInterval(() => { this.tick(); this.publish(); }, 1000));
    this.timers.push(setInterval(() => this.tick(), 100));
    this.publish();
  }

  join(code: string, name: string, loadout: Loadout): void {
    this.host = false;
    this.me = newId();
    const ch = this.open(code);
    ch.postMessage({ t: 'hello', id: this.me, name, loadout } satisfies Msg);
    // no host answers: the room is closed or expired
    setTimeout(() => { if (!this.joined && this.ch) { this.ev.error('closed'); this.leave(); } }, 1600);
    this.timers.push(setInterval(() => {
      if (!this.joined) return;
      this.ch?.postMessage({ t: 'ping', id: this.me, at: performance.now() } satisfies Msg);
      if (performance.now() - this.lastState > 3500) { this.ev.error('host-left'); this.leave(); }
    }, 1000));
  }

  send(it: Intent): void {
    if (this.host) { if (this.apply(this.me, it)) this.publish(); }
    else this.ch?.postMessage({ t: 'intent', id: this.me, it } satisfies Msg);
  }

  leave(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    window.removeEventListener('pagehide', this.onUnload);
    if (this.ch) {
      try { this.ch.postMessage((this.host ? { t: 'closed' } : { t: 'bye', id: this.me }) satisfies Msg); } catch { /* closed */ }
      this.ch.close();
    }
    this.ch = null;
    this.snap = null;
  }

  protected publish(): void {
    if (!this.snap || !this.host) return;
    this.ch?.postMessage({ t: 'state', snap: this.snap } satisfies Msg);
    this.ev.state(structuredClone(this.snap));
  }

  private onMsg(m: Msg): void {
    if (this.host) {
      const s = this.snap;
      if (!s) return;
      if (m.t === 'hello') {
        if (s.players.some((p) => p.id === m.id)) return;
        if (s.players.filter((p) => !p.bot).length >= LOBBY_SIZE) { this.ch?.postMessage({ t: 'refuse', to: m.id, why: 'full' } satisfies Msg); return; }
        if (s.phase === 'countdown' || s.phase === 'race') { this.ch?.postMessage({ t: 'refuse', to: m.id, why: 'closed' } satisfies Msg); return; }
        const used = new Set(s.players.filter((p) => !p.bot).map((p) => p.slot));
        let slot = 1;
        while (used.has(slot)) slot++;
        s.players.push({ id: m.id, name: m.name, slot, ready: false, host: false, ping: null, loadout: { ...DEFAULT_LOADOUT, ...m.loadout } });
        // a human takes the seat of the most recently added bot
        this.syncBots();
        this.ch?.postMessage({ t: 'welcome', to: m.id } satisfies Msg);
        this.publish();
      } else if (m.t === 'intent') {
        if (this.apply(m.id, m.it)) this.publish();
      } else if (m.t === 'bye') {
        const n = s.players.length;
        s.players = s.players.filter((p) => p.id !== m.id);
        if (s.players.length !== n) { this.syncBots(); this.publish(); }
      } else if (m.t === 'ping') {
        this.ch?.postMessage({ t: 'pong', to: m.id, at: m.at } satisfies Msg);
      }
      return;
    }
    // guest
    if (m.t === 'welcome' && m.to === this.me) { this.joined = true; this.lastState = performance.now(); }
    else if (m.t === 'refuse' && m.to === this.me) { this.ev.error(m.why); this.leave(); }
    else if (m.t === 'state' && this.joined) {
      this.lastState = performance.now();
      // the room is shared state; "you" is this window
      this.ev.state({ ...m.snap, youId: this.me });
    } else if (m.t === 'closed') { this.ev.error('host-left'); this.leave(); }
    else if (m.t === 'pong' && m.to === this.me) {
      const ms = Math.max(1, Math.round(performance.now() - m.at));
      this.ev.ping?.(ms);
      this.send({ op: 'ping', value: ms });
    }
  }
}
