/**
 * Real-time check against a running game server (directly or through the Vite
 * /ws proxy): two scripted clients create/join a room, race with the expert
 * driver over real sockets and the real rollback core, and compare every hash.
 *   node --experimental-strip-types scripts/bot-clients.ts ws://127.0.0.1:5287/ws
 */
import { WebSocket } from 'ws';
import { INPUT_DELAY_TICKS, PROTOCOL_VERSION, RollbackCore, netConfig, replayNet, ACTION_CODES, simFingerprint } from '@kasseal/seal-race-net';
import type { ClientMsg, RaceInfo, RaceResults, ServerMsg } from '@kasseal/seal-race-net';
import { TICK_HZ, expertInputs } from '@kasseal/seal-race-sim';

const url = process.argv[2] ?? 'ws://127.0.0.1:5288/ws';

class Bot {
  ws: WebSocket;
  name: string;
  room: string | null = null;
  core: RollbackCore | null = null;
  info: RaceInfo | null = null;
  startAt: number | null = null;
  offset = 0;
  rtt = 50;
  results: RaceResults | null = null;
  log: [number, number, number][] = [];
  sent = 0;
  constructor(name: string) {
    this.name = name;
    this.ws = new WebSocket(url, { headers: { origin: 'http://127.0.0.1:5199' } });
    this.ws.on('message', (d) => this.on(JSON.parse(d.toString()) as ServerMsg));
  }
  open(): Promise<void> { return new Promise((r, j) => { this.ws.once('open', () => r()); this.ws.once('error', j); }); }
  send(m: ClientMsg): void { this.ws.send(JSON.stringify(m)); }
  wait(pred: () => boolean, ms = 20000): Promise<void> {
    const t0 = Date.now();
    return new Promise((r, j) => { const i = setInterval(() => { if (pred()) { clearInterval(i); r(); } else if (Date.now() - t0 > ms) { clearInterval(i); j(new Error(`${this.name}: timeout`)); } }, 10); });
  }
  on(m: ServerMsg): void {
    switch (m.t) {
      case 'joined': this.room = m.room.code; break;
      case 'error': console.log(this.name, 'error', m.code, m.msg ?? ''); break;
      case 'pong': { const now = performance.now(); this.rtt = now - m.c; this.offset = m.s - (m.c + this.rtt / 2); break; }
      case 'raceLoad': this.info = m.race; this.core = new RollbackCore(netConfig(m.race), m.race.bots, m.race.you); this.send({ t: 'loaded', race: m.race.id }); break;
      case 'raceStart': this.startAt = m.startAt; break;
      case 'frames': this.core?.frames(m.upTo, m.f, m.h); break;
      case 'snap': this.core?.restore(m.snap); break;
      case 'drop': this.core?.drop(m.seq); break;
      case 'raceEnd': this.results = m.results; this.log = m.log; break;
      default: break;
    }
  }
  frame(): void {
    const core = this.core;
    if (!core || this.startAt === null || this.results) return;
    if (core.mismatch) { console.log(this.name, 'hash mismatch at', core.mismatch.tick); this.send({ t: 'resync', race: this.info!.id }); core.mismatch = null; }
    const serverNow = performance.now() + this.offset;
    const target = Math.floor(((serverNow - this.startAt) * TICK_HZ) / 1000) + Math.ceil(((this.rtt / 2) * TICK_HZ) / 1000) + 1;
    const p = core.pred;
    while (p.tick < target) {
      const before = p.tick;
      core.advance(p.tick + 1);
      if (p.tick === before) break;
      if (p.phase === 'racing') {
        const out: [number, number, number][] = [];
        for (const a of expertInputs(p, core.mySeat)) { const r = core.addLocal(a.action, p.tick + INPUT_DELAY_TICKS); if (r) out.push([r.seq, r.tick, r.code]); }
        if (out.length) { this.sent += out.length; this.send({ t: 'in', race: this.info!.id, i: out }); }
      }
    }
  }
}

const a = new Bot('Alpha');
const b = new Bot('Bravo');
await Promise.all([a.open(), b.open()]);
const pinger = setInterval(() => { for (const x of [a, b]) x.send({ t: 'ping', c: Math.round(performance.now()), rtt: Math.round(x.rtt) }); }, 500);
a.send({ t: 'create', v: PROTOCOL_VERSION, fp: simFingerprint(), name: 'Alpha' });
await a.wait(() => a.room !== null);
b.send({ t: 'join', v: PROTOCOL_VERSION, fp: simFingerprint(), room: a.room!, name: 'Bravo' });
await b.wait(() => b.room !== null);
console.log('room', a.room);
a.send({ t: 'ready', ready: true });
b.send({ t: 'ready', ready: true });
await new Promise((r) => setTimeout(r, 300));
a.send({ t: 'start' });
const loop = setInterval(() => { a.frame(); b.frame(); }, 16);
const t0 = Date.now();
await Promise.all([a.wait(() => a.results !== null, 120000), b.wait(() => b.results !== null, 120000)]);
clearInterval(loop);
clearInterval(pinger);
const fin = a.results!.finishHash;
const re = replayNet(netConfig(a.info!), a.info!.bots, a.log.map(([tick, seat, code]) => ({ tick, seat, action: ACTION_CODES[code]! })));
console.log(`race took ${((Date.now() - t0) / 1000).toFixed(1)} s; inputs sent ${a.sent} + ${b.sent}`);
console.log('server', fin, '| Alpha conf', a.core!.finishHash, '| Bravo conf', b.core!.finishHash, '| replay', re.hash);
console.log('hash checks', a.core!.hashChecks, b.core!.hashChecks, '| rollbacks', a.core!.rollbacks, b.core!.rollbacks, '| mismatches', a.core!.mismatch, b.core!.mismatch);
console.log('podium', a.results!.rows.slice(0, 3).map((r) => `${r.place}. ${r.name}${r.isBot ? ' (bot)' : ''}`).join(', '));
const ok = a.core!.finishHash === fin && b.core!.finishHash === fin && re.hash === fin;
console.log(ok ? 'OK: all hashes match' : 'FAIL');
a.ws.close(); b.ws.close();
process.exit(ok ? 0 : 1);
