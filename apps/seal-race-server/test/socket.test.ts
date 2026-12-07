/** The real WebSocket server on a random port: origin checks, health, lobby + race start, resume over a new socket. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, simFingerprint } from '@kasseal/seal-race-net';
import { SEATS } from '@kasseal/seal-race-sim';
import type { ClientMsg, ServerMsg } from '@kasseal/seal-race-net';
import { startServer } from '../src/server.ts';
import { testConfig } from './harness.ts';

class Sock {
  readonly ws: WebSocket;
  readonly msgs: ServerMsg[] = [];
  private waiters: { t: string; pred: (m: ServerMsg) => boolean; done: (m: ServerMsg) => void }[] = [];
  constructor(url: string, origin?: string) {
    this.ws = new WebSocket(url, origin ? { headers: { origin } } : {});
    this.ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as ServerMsg;
      this.msgs.push(m);
      this.waiters = this.waiters.filter((w) => {
        if (w.t === m.t && w.pred(m)) { w.done(m); return false; }
        return true;
      });
    });
  }
  open(): Promise<void> {
    return new Promise((res, rej) => { this.ws.once('open', () => res()); this.ws.once('error', rej); });
  }
  send(m: ClientMsg): void {
    this.ws.send(JSON.stringify(m));
  }
  next<T extends ServerMsg['t']>(t: T, pred: (m: Extract<ServerMsg, { t: T }>) => boolean = () => true, ms = 5000): Promise<Extract<ServerMsg, { t: T }>> {
    const have = this.msgs.find((m) => m.t === t && pred(m as Extract<ServerMsg, { t: T }>));
    if (have) return Promise.resolve(have as Extract<ServerMsg, { t: T }>);
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`timeout waiting for ${t}`)), ms);
      this.waiters.push({ t, pred: pred as (m: ServerMsg) => boolean, done: (m) => { clearTimeout(timer); res(m as Extract<ServerMsg, { t: T }>); } });
    });
  }
}

test('websocket server: lobby, race start, frames, resume, origin and health', async () => {
  const srv = await startServer(testConfig({ port: 0, startLeadMs: 300 }));
  const url = `ws://127.0.0.1:${srv.port}/ws`;
  try {
    const health = await fetch(`http://127.0.0.1:${srv.port}/health`).then((r) => r.json() as Promise<{ ok: boolean }>);
    assert.equal(health.ok, true);

    // a foreign page origin is refused
    const evil = new WebSocket(url, { headers: { origin: 'https://evil.example' } });
    const code = await new Promise<number>((res) => evil.on('unexpected-response', (_q, r) => res(r.statusCode ?? 0)));
    assert.equal(code, 403);

    const a = new Sock(url, 'http://localhost:5199');
    const b = new Sock(url, 'http://127.0.0.1:5199');
    await Promise.all([a.open(), b.open()]);
    a.send({ t: 'create', v: PROTOCOL_VERSION, fp: simFingerprint(), name: 'Alpha', loadout: { bodyColor: 'coral' } });
    const joinedA = await a.next('joined');
    const room = joinedA.room.code;
    b.send({ t: 'join', v: PROTOCOL_VERSION, fp: simFingerprint(), room, name: 'Bravo' });
    const joinedB = await b.next('joined');
    assert.equal(joinedB.room.players.length, 2);
    assert.equal(joinedB.room.players[0]!.loadout.bodyColor, 'coral');

    // junk is answered, not fatal
    a.ws.send('{"t":"nope"}');
    assert.equal((await a.next('error')).code, 'bad-request');

    a.send({ t: 'ready', ready: true });
    b.send({ t: 'ready', ready: true });
    await a.next('room', (m) => m.room.players.every((p) => p.ready));
    a.send({ t: 'start' });
    const [la, lb] = await Promise.all([a.next('raceLoad'), b.next('raceLoad')]);
    assert.equal(la.race.you, 0);
    assert.equal(lb.race.you, 1);
    a.send({ t: 'loaded', race: la.race.id });
    b.send({ t: 'loaded', race: lb.race.id });
    const [sa, sb] = await Promise.all([a.next('raceStart'), b.next('raceStart')]);
    assert.equal(sa.startAt, sb.startAt);

    // clock sync
    a.send({ t: 'ping', c: 123, rtt: 4 });
    const pong = await a.next('pong');
    assert.equal(pong.c, 123);
    assert.ok(pong.s >= sa.now);

    // frames flow, with hashes
    await a.next('frames', (m) => (m.h?.length ?? 0) > 0, 5000);
    a.send({ t: 'in', race: la.race.id, i: [[1, 200, 1]] });

    // Bravo's socket dies; a new socket resumes the seat
    b.ws.terminate();
    await a.next('notice', (m) => m.kind === 'player-dropped');
    const b2 = new Sock(url, 'http://localhost:5199');
    await b2.open();
    b2.send({ t: 'resume', v: PROTOCOL_VERSION, fp: simFingerprint(), room, token: joinedB.you.token });
    const rj = await b2.next('joined');
    assert.equal(rj.resumed, true);
    const rl = await b2.next('raceLoad');
    assert.equal(rl.race.you, 1);
    await b2.next('raceStart');
    const snap = await b2.next('snap');
    assert.equal(snap.snap.seals.length, SEATS);
    const fr = await b2.next('frames');
    assert.ok(fr.upTo >= snap.snap.tick);

    a.ws.close();
    b2.ws.close();
  } finally {
    await srv.close();
  }
});

test('websocket server: per-IP socket cap and oversize frames', async () => {
  const srv = await startServer(testConfig({ port: 0, maxConnsPerIp: 2 }));
  const url = `ws://127.0.0.1:${srv.port}/ws`;
  try {
    const s1 = new Sock(url);
    const s2 = new Sock(url);
    await Promise.all([s1.open(), s2.open()]);
    const s3 = new WebSocket(url);
    const code = await new Promise<number>((res) => s3.on('unexpected-response', (_q, r) => res(r.statusCode ?? 0)));
    assert.equal(code, 429);
    const closed = new Promise<number>((res) => s1.ws.on('close', (c) => res(c)));
    s1.ws.send('x'.repeat(10_000));
    assert.equal(await closed, 1009, 'message too big');
    s2.ws.close();
  } finally {
    await srv.close();
  }
});

test('websocket server: Quick Race over real sockets (same room, Start now wakes the idle pump), /stats', async () => {
  const pub = { ...testConfig().pub, soloSkipMs: 300, startNowMs: 300 };
  const srv = await startServer(testConfig({ port: 0, startLeadMs: 300, pub }));
  const url = `ws://127.0.0.1:${srv.port}/ws`;
  try {
    const empty = await fetch(`http://127.0.0.1:${srv.port}/stats`);
    assert.equal(empty.status, 200);
    assert.match(String(empty.headers.get('cache-control')), /max-age=2/);
    assert.deepEqual(await empty.json(), { online: 0, racing: 0, publicRooms: 0, filling: 0 });
    const a = new Sock(url);
    const b = new Sock(url);
    await Promise.all([a.open(), b.open()]);
    a.send({ t: 'queue', v: PROTOCOL_VERSION, fp: simFingerprint(), name: 'Seal' });
    const ja = await a.next('joined');
    assert.equal(ja.room.kind, 'public');
    b.send({ t: 'queue', v: PROTOCOL_VERSION, fp: simFingerprint(), name: 'Seal' });
    const jb = await b.next('joined');
    assert.equal(jb.room.code, ja.room.code, 'both in one room');
    assert.deepEqual(jb.room.players.map((p) => p.name), ['Seal', 'Seal 2']);
    await new Promise((r) => setTimeout(r, 350));
    a.send({ t: 'startNow', on: true });
    b.send({ t: 'startNow', on: true });
    // with no race anywhere the pump idles at 1 s; the moved-up start must not wait for it
    const t0 = Date.now();
    const load = await a.next('raceLoad', () => true, 3000);
    assert.ok(Date.now() - t0 < 900, `raceLoad after ${Date.now() - t0} ms`);
    assert.equal(load.race.humans.length, 2);
    assert.equal(load.race.seats, SEATS);
    a.send({ t: 'loaded', race: load.race.id });
    b.send({ t: 'loaded', race: (await b.next('raceLoad')).race.id });
    await a.next('raceStart');
    await new Promise((r) => setTimeout(r, 2100));
    const stats = await fetch(`http://127.0.0.1:${srv.port}/stats`).then((r) => r.json());
    assert.deepEqual(stats, { online: 2, racing: 2, publicRooms: 1, filling: 0 });
    a.send({ t: 'cancel' });
    assert.equal((await a.next('cancelled')).reason, 'cancel');
    a.ws.close();
    b.ws.close();
  } finally {
    await srv.close();
  }
});
