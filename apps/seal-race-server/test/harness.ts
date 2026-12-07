/**
 * In-process test harness: a RoomManager on a fake clock, and fake clients
 * whose messages travel with a fixed one-way latency (JSON round-trip, as on
 * the wire). Each racing client runs the real RollbackCore.
 */
import { INPUT_DELAY_TICKS, PROTOCOL_VERSION, RollbackCore, netConfig, simFingerprint } from '@kasseal/seal-race-net';
import type { ClientMsg, RaceInfo, RaceResults, RoomView, ServerMsg } from '@kasseal/seal-race-net';
import { TICK_HZ, expertInputs } from '@kasseal/seal-race-sim';
import { loadConfig } from '../src/config.ts';
import type { ServerConfig } from '../src/config.ts';
import { RoomManager } from '../src/rooms.ts';
import type { Conn, RaceFactory } from '../src/rooms.ts';

export function testConfig(over: Partial<ServerConfig> = {}): ServerConfig {
  return { ...loadConfig({}), metricsPort: null, ...over };
}

export class World {
  now = 1_000;
  readonly manager: RoomManager;
  readonly clients: TestClient[] = [];
  /** `seed` fixes every race's seed (the harness has no other randomness, so a race is then reproducible). */
  constructor(cfg: ServerConfig = testConfig(), seed?: () => number, makeRace?: RaceFactory) {
    this.manager = new RoomManager(cfg, () => this.now, undefined, seed, makeRace);
  }

  client(ip = '10.0.0.1', latencyMs = 0): TestClient {
    const c = new TestClient(this, ip, latencyMs);
    this.clients.push(c);
    return c;
  }

  /** Advance time in steps, delivering messages, pumping the server and running clients. */
  run(ms: number, stepMs = 4, until?: () => boolean): void {
    const end = this.now + ms;
    while (this.now < end) {
      this.now = Math.min(end, this.now + stepMs);
      for (const c of this.clients) c.deliverToServer();
      this.manager.pump(this.now);
      for (const c of this.clients) c.deliverToClient();
      for (const c of this.clients) c.frame();
      if (until?.()) return;
    }
  }

  /** Deliver everything due now without advancing time. */
  settle(): void {
    for (let i = 0; i < 4; i++) {
      for (const c of this.clients) c.deliverToServer();
      for (const c of this.clients) c.deliverToClient();
    }
  }
}

export class TestClient {
  readonly world: World;
  readonly ip: string;
  latencyMs: number;
  conn: Conn;
  connected = true;
  readonly inbox: ServerMsg[] = [];
  private toServer: { at: number; msg: ClientMsg; conn: Conn }[] = [];
  private toClient: { at: number; msg: ServerMsg; conn: Conn }[] = [];
  room: RoomView | null = null;
  me: { id: string; token: string } | null = null;
  race: RaceInfo | null = null;
  core: RollbackCore | null = null;
  startAt: number | null = null;
  results: RaceResults | null = null;
  endLog: [number, number, number][] | null = null;
  /** Drive the local seal with the sim's expert driver. */
  autopilot = true;
  /** Send every input twice (duplicate test). */
  duplicate = false;
  /** Override the lead (ticks ahead of the server); a too-small lead makes every input late. */
  leadOverride: number | null = null;
  sentInputs = 0;
  resyncs = 0;
  drops = 0;
  /** Inputs sent again after a reconnect. */
  resent = 0;

  constructor(world: World, ip: string, latencyMs: number) {
    this.world = world;
    this.ip = ip;
    this.latencyMs = latencyMs;
    this.conn = this.makeConn();
  }

  private makeConn(): Conn {
    const conn: Conn = {
      ip: this.ip,
      send: (msg) => {
        if (this.conn !== conn || !this.connected) return;
        this.toClient.push({ at: this.world.now + this.latencyMs, msg: JSON.parse(JSON.stringify(msg)) as ServerMsg, conn });
      },
    };
    return conn;
  }

  send(msg: ClientMsg): void {
    if (!this.connected) return;
    this.toServer.push({ at: this.world.now + this.latencyMs, msg: JSON.parse(JSON.stringify(msg)) as ClientMsg, conn: this.conn });
  }

  /** Send now, with no latency, and process the answers (lobby tests). */
  now(msg: ClientMsg): void {
    this.world.manager.handle(this.conn, JSON.parse(JSON.stringify(msg)) as ClientMsg);
    for (const c of this.world.clients) c.deliverToClient(true);
  }

  deliverToServer(): void {
    const due = this.toServer.filter((m) => m.at <= this.world.now);
    this.toServer = this.toServer.filter((m) => m.at > this.world.now);
    for (const m of due) if (m.conn === this.conn) this.world.manager.handle(m.conn, m.msg);
  }

  deliverToClient(all = false): void {
    const due = this.toClient.filter((m) => all || m.at <= this.world.now);
    this.toClient = this.toClient.filter((m) => !(all || m.at <= this.world.now));
    for (const m of due) if (m.conn === this.conn) this.receive(m.msg);
  }

  /** Drop the socket (no close handshake reaches us after this). */
  drop(): void {
    this.connected = false;
    this.world.manager.disconnect(this.conn);
    this.toServer = [];
    this.toClient = [];
  }

  /** A new socket: resume with the token. */
  reconnect(): void {
    this.connected = true;
    this.conn = this.makeConn();
    if (!this.room || !this.me) return;
    this.send({ t: 'resume', v: PROTOCOL_VERSION, fp: simFingerprint(), room: this.room.code, token: this.me.token });
    // as the client's store: the recent unconfirmed inputs go again right after the resume
    if (this.core && this.race && this.startAt !== null && this.results?.raceNo !== this.race.id) {
      const present = Math.floor(((this.world.now - this.startAt) * TICK_HZ) / 1000);
      const out = this.core.resendAfterReconnect(present);
      if (out.length) { this.resent += out.length; this.send({ t: 'in', race: this.race.id, i: out }); }
    }
  }

  last<T extends ServerMsg['t']>(t: T): Extract<ServerMsg, { t: T }> | undefined {
    for (let i = this.inbox.length - 1; i >= 0; i--) if (this.inbox[i]!.t === t) return this.inbox[i] as Extract<ServerMsg, { t: T }>;
    return undefined;
  }

  count(t: ServerMsg['t']): number {
    return this.inbox.filter((m) => m.t === t).length;
  }

  private receive(msg: ServerMsg): void {
    this.inbox.push(msg);
    switch (msg.t) {
      case 'joined': this.me = msg.you; this.room = msg.room; break;
      case 'room': this.room = msg.room; break;
      case 'closed': this.room = null; break;
      case 'cancelled': this.room = null; break;
      case 'raceLoad':
        if (!this.core || this.race?.id !== msg.race.id) {
          this.race = msg.race;
          this.core = new RollbackCore(netConfig(msg.race), msg.race.bots, msg.race.you);
          this.startAt = null;
        }
        this.send({ t: 'loaded', race: msg.race.id });
        break;
      case 'raceStart': this.startAt = msg.startAt; break;
      case 'frames': this.core?.frames(msg.upTo, msg.f, msg.h); break;
      case 'snap': this.core?.restore(msg.snap); break;
      case 'drop': this.drops++; this.core?.drop(msg.seq); break;
      case 'raceEnd': this.results = msg.results; this.endLog = msg.log; break;
      default: break;
    }
  }

  /** One client frame: advance the prediction to the present and act. */
  frame(): void {
    const core = this.core;
    if (!core || this.startAt === null || !this.connected || this.results?.raceNo === this.race?.id) return;
    if (core.mismatch) {
      this.resyncs++;
      this.send({ t: 'resync', race: this.race!.id });
      core.mismatch = null;
    }
    const serverTick = Math.floor(((this.world.now - this.startAt) * TICK_HZ) / 1000);
    const lead = this.leadOverride ?? Math.ceil((this.latencyMs * TICK_HZ) / 1000) + 1;
    if (serverTick < 0) return;
    const target = serverTick + lead;
    const p = core.pred;
    while (p.tick < target) {
      const before = p.tick;
      core.advance(p.tick + 1);
      if (p.tick === before) break;
      if (this.autopilot && p.phase === 'racing' && core.mySeat >= 0) {
        const acts = expertInputs(p, core.mySeat);
        // like a real player, never 15 s without a key (the expert can coast that long on a straight, and the server
        // then marks the racer auto-driven, which made ranked tests flaky): a harmless key every 5 s
        if (acts.length === 0 && p.tick % (5 * 60) === 0) acts.push({ tick: p.tick, seat: core.mySeat, action: 'train-off' });
        const out: [number, number, number][] = [];
        for (const a of acts) {
          const r = core.addLocal(a.action, p.tick + INPUT_DELAY_TICKS);
          if (r) out.push([r.seq, r.tick, r.code]);
        }
        if (out.length) {
          this.sentInputs += out.length;
          this.send({ t: 'in', race: this.race!.id, i: out });
          if (this.duplicate) this.send({ t: 'in', race: this.race!.id, i: out });
        }
      }
    }
  }
}

export function create(c: TestClient, name: string): void {
  c.now({ t: 'create', v: PROTOCOL_VERSION, fp: simFingerprint(), name });
}

export function join(c: TestClient, code: string, name: string): void {
  c.now({ t: 'join', v: PROTOCOL_VERSION, fp: simFingerprint(), room: code, name });
}

export function queue(c: TestClient, name: string): void {
  c.now({ t: 'queue', v: PROTOCOL_VERSION, fp: simFingerprint(), name });
}
