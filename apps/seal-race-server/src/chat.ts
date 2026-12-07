/**
 * Lobby chat on the server: fully automatic, nothing to watch.
 * - typed lines go through the filter (chatFilter.ts) and a rate limit
 *   (burst 3, one a second; a repeat within 30 s is dropped);
 * - refusals add strikes, and enough strikes auto-mute typing for 30 s, then
 *   2 min, 10 min, 1 h (keyed by IP so a new name or room does not reset it);
 * - quick-chat presets and emotes need no filter, only the rate limit;
 * - nothing is stored except each room's last CHAT_HISTORY lines in memory,
 *   dropped when the room closes. No logs, no reports.
 * Chat is lobby-only: a player with a seat in a loading or running race cannot send.
 */
import { CHAT_HISTORY, EMOTES, QUICK_PHRASES } from '@kasseal/seal-race-net';
import type { ChatLine, ChatMode, ChatRefusal, ChatSys, ServerMsg } from '@kasseal/seal-race-net';
import { filterChat } from './chatFilter.ts';
import { TokenBucket } from './limits.ts';
import type { ServerMetrics } from './metrics.ts';
import type { Player, Room } from './rooms.ts';

export interface ChatConfig {
  /** SEAL_RACE_CHAT=0 turns all chat off (typed and quick). */
  enabled: boolean;
  /** SEAL_RACE_CHAT_PUBLIC=typed|quick|off: what public rooms allow (default typed). */
  publicMode: ChatMode;
  burst: number;
  refillMs: number;
  /** The same line again within this long is dropped. */
  dupMs: number;
  /** Strikes that trigger an auto-mute … */
  strikesToMute: number;
  /** … one strike fades every this long … */
  strikeDecayMs: number;
  /** … and the mutes, one step longer each time. */
  muteMs: readonly number[];
  /** A sender with no mute for this long starts again at the first step. */
  muteResetMs: number;
}

function int(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const n = Number.parseInt(env[name] ?? '', 10);
  return Number.isFinite(n) ? n : def;
}

export function loadChatConfig(env: NodeJS.ProcessEnv = process.env): ChatConfig {
  const pm = env.SEAL_RACE_CHAT_PUBLIC;
  return {
    enabled: (env.SEAL_RACE_CHAT ?? '1') !== '0',
    publicMode: pm === 'quick' || pm === 'off' ? pm : 'typed',
    burst: int(env, 'SEAL_RACE_CHAT_BURST', 3),
    refillMs: int(env, 'SEAL_RACE_CHAT_REFILL_MS', 1_000),
    dupMs: 30_000,
    strikesToMute: 4,
    strikeDecayMs: 60_000,
    muteMs: [30_000, 120_000, 600_000, 3_600_000],
    muteResetMs: 3_600_000,
  };
}

/** Strikes per refusal (a seed-phrase warning protects the sender: no strike). */
const STRIKES: Partial<Record<ChatRefusal, number>> = { rate: 1, duplicate: 1, blocked: 2, link: 1, address: 1 };

/** One sender (an IP): rate limit, strikes, mute. */
interface Sender {
  bucket: TokenBucket;
  strikes: number;
  strikeAt: number;
  mutedUntil: number;
  level: number;
  lastMuteAt: number;
  lastText: string;
  lastTextAt: number;
  seen: number;
}

interface RoomChat {
  lines: ChatLine[];
  /** Private rooms: the host switched typing off (quick chat stays). */
  typingOff: boolean;
}

/**
 * CHAIN: chat on Kaspa. `canChat` false = read-only ("Top up to chat"); `stamp` gives an accepted line its
 * sequence number and dot before it is broadcast. Absent = chat off chain, exactly as before.
 */
export interface ChatChainHook {
  canChat(room: Room, player: Player): boolean;
  stamp(room: Room, player: Player, line: ChatLine): void;
}

export class ChatHub {
  /** CHAIN: set when chat lines are Kaspa records (SEAL_RACE_CHAT_ON_CHAIN). */
  chainHook: ChatChainHook | null = null;
  private readonly cfg: ChatConfig;
  private readonly metrics: ServerMetrics;
  private readonly rooms = new Map<string, RoomChat>();
  private readonly senders = new Map<string, Sender>();
  private nextId = 1;

  constructor(cfg: ChatConfig, metrics: ServerMetrics) {
    this.cfg = cfg;
    this.metrics = metrics;
  }

  /** What this room allows now. */
  mode(room: Room): ChatMode {
    if (!this.cfg.enabled) return 'off';
    if (room.pub) return this.cfg.publicMode;
    return this.rooms.get(room.code)?.typingOff ? 'quick' : 'typed';
  }

  /** Private room host: typing on or off (quick chat stays on). */
  setTyping(room: Room, on: boolean): void {
    if (room.pub || !this.cfg.enabled) return;
    const rc = this.of(room);
    if (rc.typingOff === !on) return;
    rc.typingOff = !on;
    this.post(room, { id: 0, from: '', name: '', text: '', sys: on ? 'typing-on' : 'typing-off' });
  }

  /** A typed line. */
  text(room: Room, player: Player, raw: string, now: number): void {
    const conn = player.conn;
    if (!conn) return;
    const mode = this.mode(room);
    const refuse = (reason: ChatRefusal, ms?: number) => {
      this.metrics.chatRefused.inc(1, { reason });
      conn.send(ms === undefined ? { t: 'chatRefused', reason } : { t: 'chatRefused', reason, for: Math.ceil(ms) });
    };
    if (mode === 'off') return refuse('off');
    if (mode === 'quick') return refuse('typing-off');
    if (player.seat >= 0) return refuse('in-race');
    if (this.chainHook && !this.chainHook.canChat(room, player)) return refuse('top-up'); // CHAIN: read-only without a deposit
    const s = this.sender(player.ip, now);
    if (s.mutedUntil > now) return refuse('muted', s.mutedUntil - now);
    const f = filterChat(raw);
    if (!f.ok) {
      if (f.reason !== 'empty' && f.reason !== 'too-long') this.strike(s, f.reason, now);
      return refuse(f.reason);
    }
    if (f.text.toLowerCase() === s.lastText && now - s.lastTextAt < this.cfg.dupMs) {
      this.strike(s, 'duplicate', now);
      return refuse('duplicate');
    }
    if (!s.bucket.take(now)) {
      this.strike(s, 'rate', now);
      return s.mutedUntil > now ? refuse('muted', s.mutedUntil - now) : refuse('rate');
    }
    s.lastText = f.text.toLowerCase();
    s.lastTextAt = now;
    if (f.masked > 0) this.metrics.chatMasked.inc();
    this.metrics.chatMessages.inc(1, { kind: 'typed', room: room.kind });
    this.post(room, { id: 0, from: player.id, name: player.name, text: f.text }, undefined, player);
  }

  /** A quick-chat preset (q) or an emote (e): no filter, only the rate limit. */
  quick(room: Room, player: Player, q: number | undefined, e: number | undefined, now: number): void {
    const conn = player.conn;
    if (!conn) return;
    if (this.mode(room) === 'off') { this.metrics.chatRefused.inc(1, { reason: 'off' }); conn.send({ t: 'chatRefused', reason: 'off' }); return; }
    if (player.seat >= 0) { conn.send({ t: 'chatRefused', reason: 'in-race' }); return; }
    const okQ = q !== undefined && q >= 0 && q < QUICK_PHRASES.length;
    const okE = e !== undefined && e >= 0 && e < EMOTES.length;
    if (okQ === okE) return; // exactly one of them
    if (this.chainHook && !this.chainHook.canChat(room, player)) { conn.send({ t: 'chatRefused', reason: 'top-up' }); return; } // CHAIN
    const s = this.sender(player.ip, now);
    if (!s.bucket.take(now)) {
      this.metrics.chatRefused.inc(1, { reason: 'rate' });
      conn.send({ t: 'chatRefused', reason: 'rate' });
      return;
    }
    this.metrics.chatMessages.inc(1, { kind: okQ ? 'quick' : 'emote', room: room.kind });
    const line: ChatLine = { id: 0, from: player.id, name: player.name, text: '' };
    if (okQ) line.q = q!; else line.e = e!;
    this.post(room, line, undefined, player);
  }

  /** A system line (joined, left …) to everyone in the room. */
  sys(room: Room, sys: ChatSys, name = '', except?: Player, n?: number): void {
    if (!this.cfg.enabled) return;
    const line: ChatLine = { id: 0, from: '', name, text: '', sys };
    if (n !== undefined) line.n = n;
    this.post(room, line, except);
  }

  /** The room's last lines to one player (on joining, a resume or a merge). `extra` is a line for them alone. */
  history(room: Room, player: Player, extra?: ChatSys): void {
    if (!this.cfg.enabled || !player.conn) return;
    const lines = (this.rooms.get(room.code)?.lines ?? []).slice();
    if (extra) lines.push({ id: this.nextId++, from: '', name: '', text: '', sys: extra });
    player.conn.send({ t: 'chatHistory', lines });
  }

  /**
   * A merge: `from`'s lines join `to`'s (by id, the last CHAT_HISTORY), and
   * `to`'s own players get one "N racers moved in" line.
   */
  merge(from: Room, to: Room, movers: readonly Player[]): void {
    if (!this.cfg.enabled) return;
    const a = this.rooms.get(from.code)?.lines ?? [];
    const rc = this.of(to);
    rc.lines = rc.lines.concat(a).sort((x, y) => x.id - y.id).slice(-CHAT_HISTORY);
    this.rooms.delete(from.code);
    const stay = to.players.filter((p) => !movers.includes(p));
    const line: ChatLine = { id: this.nextId++, from: '', name: '', text: '', sys: 'moved-in', n: movers.length };
    rc.lines.push(line);
    if (rc.lines.length > CHAT_HISTORY) rc.lines.shift();
    send(stay, { t: 'chatMsg', line });
  }

  /** The room closed: its lines are gone. */
  close(code: string): void {
    this.rooms.delete(code);
  }

  /** Forget senders with nothing left to remember (full bucket, no strikes, no recent mute). */
  sweep(now: number): void {
    for (const [ip, s] of this.senders) {
      this.decay(s, now);
      if (s.strikes === 0 && s.mutedUntil <= now && now - s.lastMuteAt >= this.cfg.muteResetMs && s.bucket.full(now) && now - s.seen > 60_000) {
        this.senders.delete(ip);
      }
    }
  }

  get senderCount(): number {
    return this.senders.size;
  }

  // ---------------------------------------------------------------- inside

  private of(room: Room): RoomChat {
    let rc = this.rooms.get(room.code);
    if (!rc) { rc = { lines: [], typingOff: false }; this.rooms.set(room.code, rc); }
    return rc;
  }

  private post(room: Room, line: ChatLine, except?: Player, sender?: Player): void {
    line.id = this.nextId++;
    if (sender && this.chainHook) this.chainHook.stamp(room, sender, line); // CHAIN: seq and the dot
    const rc = this.of(room);
    rc.lines.push(line);
    if (rc.lines.length > CHAT_HISTORY) rc.lines.shift();
    send(except ? room.players.filter((p) => p !== except) : room.players, { t: 'chatMsg', line });
  }

  private sender(ip: string, now: number): Sender {
    let s = this.senders.get(ip);
    if (!s) {
      s = {
        bucket: new TokenBucket(this.cfg.burst, this.cfg.refillMs, now), strikes: 0, strikeAt: now, mutedUntil: 0, level: 0,
        lastMuteAt: -Infinity, lastText: '', lastTextAt: -Infinity, seen: now,
      };
      this.senders.set(ip, s);
    }
    s.seen = now;
    this.decay(s, now);
    return s;
  }

  private decay(s: Sender, now: number): void {
    if (s.strikes > 0) {
      const gone = Math.floor((now - s.strikeAt) / this.cfg.strikeDecayMs);
      if (gone > 0) { s.strikes = Math.max(0, s.strikes - gone); s.strikeAt += gone * this.cfg.strikeDecayMs; }
    } else s.strikeAt = now;
    if (s.level > 0 && s.mutedUntil <= now && now - s.lastMuteAt >= this.cfg.muteResetMs) s.level = 0;
  }

  private strike(s: Sender, why: ChatRefusal, now: number): void {
    const n = STRIKES[why] ?? 0;
    if (n === 0) return;
    if (s.strikes === 0) s.strikeAt = now;
    s.strikes += n;
    if (s.strikes < this.cfg.strikesToMute) return;
    const steps = this.cfg.muteMs;
    s.mutedUntil = now + steps[Math.min(s.level, steps.length - 1)]!;
    s.level++;
    s.lastMuteAt = now;
    s.strikes = 0;
    this.metrics.chatMutes.inc();
  }
}

/** One message to several players, serialised once. */
function send(players: readonly Player[], msg: ServerMsg): void {
  let text: string | null = null;
  for (const p of players) {
    const c = p.conn;
    if (!c) continue;
    if (c.sendText) c.sendText(text ??= JSON.stringify(msg), msg.t);
    else c.send(msg);
  }
}
