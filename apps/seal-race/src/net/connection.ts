/**
 * The one WebSocket to the game server: connect on demand, reconnect with
 * backoff while in a room (the server keeps the slot for 20 s), ping every 2 s
 * for the clock offset and the RTT.
 */
import { TICK_HZ } from '../game/sim';
import type { ClientMsg, ServerMsg } from '@kasseal/seal-race-net';
import { wsUrl } from './config';

export interface ConnectionHooks {
  onOpen(): void;
  onStatus(status: 'offline' | 'connecting' | 'online' | 'reconnecting'): void;
  onMessage(msg: ServerMsg): void;
  onPing(ms: number): void;
  /** Reconnecting failed for longer than the server keeps a slot. */
  onGiveUp(): void;
}

const PING_MS = 2_000;
const SAMPLES = 8;
/** Stop retrying after this long (a little over the server's 20 s grace). */
const GIVE_UP_MS = 25_000;

export class Connection {
  private ws: WebSocket | null = null;
  private readonly hooks: ConnectionHooks;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retries = 0;
  private lostAt: number | null = null;
  /** Keep the socket alive and reconnect it (true while in a room or entering one). */
  private wanted = false;
  private samples: { rtt: number; offset: number }[] = [];
  private offset = 0;
  private rtt = 100;
  private lastRtt: number | null = null;

  constructor(hooks: ConnectionHooks) {
    this.hooks = hooks;
  }

  isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  connect(): void {
    this.wanted = true;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.hooks.onStatus(this.lostAt === null ? 'connecting' : 'reconnecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl());
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      this.retries = 0;
      this.lostAt = null;
      this.samples = [];
      this.hooks.onStatus('online');
      this.ping();
      setTimeout(() => this.ping(), 150);
      setTimeout(() => this.ping(), 400);
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => this.ping(), PING_MS);
      this.hooks.onOpen();
    };
    ws.onmessage = (e) => {
      let m: ServerMsg;
      try {
        m = JSON.parse(String(e.data)) as ServerMsg;
      } catch {
        return;
      }
      if (m.t === 'pong') { this.onPong(m.c, m.s); return; }
      this.hooks.onMessage(m);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.pingTimer);
      if (!this.wanted) { this.hooks.onStatus('offline'); return; }
      if (this.lostAt === null) this.lostAt = performance.now();
      this.scheduleRetry();
    };
  }

  /** Close for good (left the room). */
  disconnect(): void {
    this.wanted = false;
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.hooks.onStatus('offline');
  }

  send(msg: ClientMsg): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /** The clock offset has at least one ping/pong sample on this socket. */
  synced(): boolean {
    return this.samples.length > 0;
  }

  /** Server clock now (ms). */
  serverNow(): number {
    return performance.now() + this.offset;
  }

  /** Ticks to run ahead of the server: one-way latency plus one tick of margin. */
  leadTicks(): number {
    return Math.min(15, Math.ceil(((this.rtt / 2) * TICK_HZ) / 1000) + 1);
  }

  private scheduleRetry(): void {
    clearTimeout(this.retryTimer);
    if (this.lostAt !== null && performance.now() - this.lostAt > GIVE_UP_MS) {
      this.wanted = false;
      this.lostAt = null;
      this.hooks.onStatus('offline');
      this.hooks.onGiveUp();
      return;
    }
    this.hooks.onStatus('reconnecting');
    const wait = Math.min(4_000, 300 * 2 ** this.retries++);
    this.retryTimer = setTimeout(() => this.connect(), wait);
  }

  private ping(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const c = Math.round(performance.now());
    this.ws.send(JSON.stringify(this.lastRtt === null ? { t: 'ping', c } : { t: 'ping', c, rtt: this.lastRtt }));
  }

  private onPong(c: number, s: number): void {
    const now = performance.now();
    const rtt = Math.max(0, now - c);
    this.lastRtt = Math.round(rtt);
    this.samples.push({ rtt, offset: s - (c + rtt / 2) });
    if (this.samples.length > SAMPLES) this.samples.shift();
    // the lowest-RTT sample has the least queueing error
    let best = this.samples[0]!;
    for (const x of this.samples) if (x.rtt < best.rtt) best = x;
    this.offset = best.offset;
    this.rtt = best.rtt;
    this.hooks.onPing(this.lastRtt);
  }
}
