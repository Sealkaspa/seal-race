/** Event-driven frames, one serialisation per broadcast, /metrics, client reports, the idle pump. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { FRAME_HEARTBEAT_TICKS, HASH_EVERY, PROTOCOL_VERSION, simFingerprint } from '@kasseal/seal-race-net';
import type { ServerMsg } from '@kasseal/seal-race-net';
import { SEATS } from '@kasseal/seal-race-sim';
import { ServerRace } from '../src/race.ts';
import { startServer } from '../src/server.ts';
import { parseClientMsg } from '../src/validate.ts';
import { World, create, join, testConfig } from './harness.ts';

const bots = Array.from({ length: SEATS - 1 }, (_, i) => i + 1);

test('frames: empty ticks wait for the heartbeat; an input or a hash goes out at once', () => {
  const r = new ServerRace(1, { track: 'glacier-run', seed: 9, seats: SEATS, bots }, 0);
  for (let i = 0; i < 200; i++) { r.stepOnce(); r.flush(); }
  // a clean point: just flushed
  r.flush(true);
  r.stepOnce();
  assert.equal(r.flush(), null, 'one empty tick: nothing yet');
  for (let i = 1; i < FRAME_HEARTBEAT_TICKS; i++) r.stepOnce();
  const hb = r.flush();
  assert.ok(hb, 'heartbeat after FRAME_HEARTBEAT_TICKS empty ticks');
  assert.equal(hb.f.length, 0);
  r.submit(0, 1, r.state.tick, 1, 0);
  r.stepOnce();
  const withInput = r.flush();
  assert.ok(withInput, 'an input goes out on its tick');
  assert.equal(withInput.f.length, 1);
  while ((r.state.tick + 1) % HASH_EVERY !== 0) { r.stepOnce(); r.flush(); }
  r.flush(true);
  r.stepOnce();
  const withHash = r.flush();
  assert.ok(withHash?.h?.length, 'a hash goes out on its tick');
  // force flushes whatever ran (before a snapshot)
  r.stepOnce();
  assert.ok(r.flush(true));
});

test('a 2-human race sends about a third of the frames it used to', () => {
  const w = new World();
  const a = w.client('1.1.1.1', 20);
  const b = w.client('2.2.2.2', 20);
  create(a, 'Alpha');
  join(b, a.room!.code, 'Bravo');
  a.now({ t: 'ready', ready: true });
  b.now({ t: 'ready', ready: true });
  a.send({ t: 'start' });
  w.run(200_000, 4, () => a.results !== null && b.results !== null);
  assert.ok(a.results);
  const frames = a.count('frames');
  const ticks = a.results.endTick;
  assert.ok(frames < ticks * 0.5, `frames ${frames} for ${ticks} ticks`);
  assert.ok(frames > ticks / FRAME_HEARTBEAT_TICKS - 10, 'every heartbeat arrives');
  assert.equal(a.core!.finishHash, a.results.finishHash);
  assert.equal(b.core!.finishHash, a.results.finishHash);
  assert.equal(a.core!.mismatch, null);
});

test('a broadcast is serialised once per room, not once per player', () => {
  const w = new World();
  const texts: string[] = [];
  const a = w.client('1.1.1.1');
  create(a, 'Alpha');
  const players = [a];
  for (let i = 0; i < 4; i++) { const c = w.client(`2.2.2.${i}`); join(c, a.room!.code, `Seal ${i}`); players.push(c); }
  // give every connection a sendText that records the exact string it got
  for (const c of players) (c.conn as { sendText?: (t: string, ty: ServerMsg['t']) => void }).sendText = (t) => { texts.push(t); c.inbox.push(JSON.parse(t) as ServerMsg); };
  const origStringify = JSON.stringify;
  let calls = 0;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => { calls++; return origStringify(...args); }) as typeof JSON.stringify;
  try {
    w.manager.handle(a.conn, { t: 'ready', ready: true });
  } finally {
    JSON.stringify = origStringify;
  }
  assert.equal(texts.length, 5, 'every player got the room update');
  assert.ok(texts.every((t) => t === texts[0]), 'the same string');
  assert.equal(calls, 1, 'serialised once');
});

test('client report: parsed strictly, one per player per race, counted in metrics', () => {
  const ok = parseClientMsg(JSON.stringify({ t: 'report', race: 1, fpsAvg: 58, fpsLow1: 41, rttP50: 30, rttP99: 70, rollbacks: 60, mismatches: 0, corrections: 55, quality: 'high', dpr10: 20 }));
  assert.ok(ok && ok.t === 'report');
  assert.equal(parseClientMsg(JSON.stringify({ t: 'report', race: 1, fpsAvg: 58.5, fpsLow1: 41, rttP50: 30, rttP99: 70, rollbacks: 60, mismatches: 0, corrections: 1, quality: 'high', dpr10: 20 })), null, 'floats refused');
  assert.equal(parseClientMsg(JSON.stringify({ t: 'report', race: 1, fpsAvg: 58, fpsLow1: 41, rttP50: 30, rttP99: 70, rollbacks: 60, mismatches: 0, corrections: 1, quality: 'potato', dpr10: 20 })), null, 'unknown tier refused');
  const huge = parseClientMsg(JSON.stringify({ t: 'report', race: 1, fpsAvg: 1e9, fpsLow1: 41, rttP50: 30, rttP99: 70, rollbacks: 60, mismatches: 0, corrections: 1, quality: 'medium', dpr10: 20 }));
  assert.ok(huge && huge.t === 'report' && huge.fpsAvg === 1000, 'clamped');

  const w = new World();
  const a = w.client('1.1.1.1');
  create(a, 'Alpha');
  a.now({ t: 'ready', ready: true });
  a.now({ t: 'start' });
  const rep = ok as Extract<typeof ok, { t: 'report' }>;
  w.manager.handle(a.conn, rep);
  w.manager.handle(a.conn, rep);
  w.manager.handle(a.conn, { ...rep, race: 7 });
  const m = w.manager.metrics;
  assert.equal(m.clientReports.get({ quality: 'high' }), 1, 'once per race; unknown races ignored');
  assert.equal(m.clientFpsAvg.total, 1);
});

const BASE_REPORT = { t: 'report', race: 1, fpsAvg: 58, fpsLow1: 41, rttP50: 30, rttP99: 70, rollbacks: 60, mismatches: 0, corrections: 55, dpr10: 20 };

test('client report: all four tiers and the adaptive-quality fields are accepted and clamped', () => {
  for (const quality of ['low', 'medium', 'high', 'ultra']) {
    const r = parseClientMsg(JSON.stringify({ ...BASE_REPORT, quality }));
    assert.ok(r && r.t === 'report' && r.quality === quality, quality);
  }
  const full = parseClientMsg(JSON.stringify({
    ...BASE_REPORT, quality: 'low', tier: 'ultra', src: 'auto', gpu: 'intel-old', hz: 60, cap: 30, rungMax: 99, rungP50: 2, deep: 1,
    scale10: 6, missPct: 400, probe10: 250, mem: 4, cores: 64,
  }));
  assert.ok(full && full.t === 'report');
  const f = full as Extract<typeof full, { t: 'report' }>;
  assert.equal(f.src, 'auto');
  assert.equal(f.tier, 'ultra');
  assert.equal(f.gpu, 'intel-old');
  assert.equal(f.hz, 60);
  assert.equal(f.cap, 30);
  assert.equal(f.deep, 1);
  assert.equal(f.rungMax, 16, 'clamped');
  assert.equal(f.missPct, 100, 'clamped');
  assert.equal(f.cores, 16, 'clamped');
  // a malformed optional field is left out; the report itself still counts
  const bad = parseClientMsg(JSON.stringify({ ...BASE_REPORT, quality: 'high', src: 'hacker', gpu: 'NVIDIA GeForce RTX 4090', hz: 59, cap: 45, rungMax: -1, scale10: 0.5, deep: true }));
  assert.ok(bad && bad.t === 'report');
  const b = bad as Extract<typeof bad, { t: 'report' }>;
  for (const k of ['src', 'gpu', 'hz', 'cap', 'rungMax', 'scale10', 'deep'] as const) assert.equal(b[k], undefined, k);
  // nothing beyond the known fields survives (no free text reaches the metrics)
  const extra = parseClientMsg(JSON.stringify({ ...BASE_REPORT, quality: 'high', renderer: 'ANGLE (Intel UHD 620)', userAgent: 'x' }));
  assert.deepEqual(Object.keys(extra!).sort(), Object.keys(parseClientMsg(JSON.stringify({ ...BASE_REPORT, quality: 'high' }))!).sort());
});

test('client report: an old client report still counts; new fields land in aggregate metrics only', () => {
  const w = new World();
  const a = w.client('1.1.1.1');
  create(a, 'Alpha');
  a.now({ t: 'ready', ready: true });
  a.now({ t: 'start' });
  const old = parseClientMsg(JSON.stringify({ ...BASE_REPORT, quality: 'medium' }))!;
  w.manager.handle(a.conn, old);
  const m = w.manager.metrics;
  assert.equal(m.clientReports.get({ quality: 'medium' }), 1);
  assert.equal(m.clientTier.get({ tier: 'medium', src: 'unknown' }), 1);
  assert.equal(m.clientRungMax.total, 0, 'no ladder data from an old client');

  const b = w.client('2.2.2.2');
  create(b, 'Bravo');
  b.now({ t: 'ready', ready: true });
  b.now({ t: 'start' });
  const neu = parseClientMsg(JSON.stringify({ ...BASE_REPORT, quality: 'medium', tier: 'low', src: 'auto', gpu: 'software', hz: 60, cap: 30, rungMax: 5, rungP50: 1, deep: 1, scale10: 6, missPct: 3, probe10: 400, mem: 2, cores: 4 }))!;
  w.manager.handle(b.conn, neu);
  assert.equal(m.clientReports.get({ quality: 'medium' }), 2, 'the legacy label still counts both');
  assert.equal(m.clientTier.get({ tier: 'low', src: 'auto' }), 1, 'the real tier from the new field');
  assert.equal(m.clientGpu.get({ gpu: 'software', deep: 'yes' }), 1);
  assert.equal(m.clientRefresh.get({ hz: '60', cap: '30' }), 1);
  assert.equal(m.clientFpsLowByTier.total({ tier: 'low' }), 1);
  assert.equal(m.clientRungMax.total, 1);
  const text = m.registry.render();
  assert.match(text, /seal_race_client_tier_total\{src="auto",tier="low"\} 1/);
  assert.match(text, /seal_race_client_fps_low1_by_tier_bucket\{tier="low",le="5"\} 0/);
  assert.match(text, /seal_race_client_fps_low1_by_tier_count\{tier="low"\} 1/);
});

test('client report metrics: label cardinality stays small whatever clients send', () => {
  const w = new World();
  const m = w.manager.metrics;
  const tiers = ['low', 'medium', 'high', 'ultra'];
  const srcs = ['auto', 'user', 'url', undefined];
  const gpus = ['software', 'intel-old', 'intel-xe', 'amd-igpu', 'amd-dgpu', 'nvidia', 'apple-m', 'apple-gpu', 'mobile', 'unknown', 'GeForce RTX 9999'];
  const hzs = [30, 60, 75, 90, 120, 144, 165, 59, 240];
  let n = 0;
  for (const quality of tiers) for (const src of srcs) for (const gpu of gpus) for (const hz of hzs) for (const cap of [0, 30, 45]) for (const deep of [0, 1]) {
    const c = w.client(`10.${n >> 16 & 255}.${n >> 8 & 255}.${n & 255}`);
    n++;
    create(c, 'P');
    c.now({ t: 'ready', ready: true });
    c.now({ t: 'start' });
    const msg = parseClientMsg(JSON.stringify({ ...BASE_REPORT, quality, src, gpu, hz, cap, deep }));
    if (msg) w.manager.handle(c.conn, msg);
    if (n > 2500) break;
  }
  // per counter: tier x src (4 x 4) + gpu x deep (10 x 3) + hz x cap (8 x 2), plus fps-low by tier (4)
  assert.ok(m.clientTier.size <= 16, `tier series ${m.clientTier.size}`);
  assert.ok(m.clientGpu.size <= 30, `gpu series ${m.clientGpu.size}`);
  assert.ok(m.clientRefresh.size <= 16, `refresh series ${m.clientRefresh.size}`);
  assert.ok(m.clientFpsLowByTier.seriesCount <= 4);
  assert.ok(m.clientTier.size + m.clientGpu.size + m.clientRefresh.size <= 4 * 3 * 10 * 7 * 2, 'within the design cap');
  assert.doesNotMatch(m.registry.render(), /RTX/);
});

function get(port: number, path: string): Promise<{ status: number; body: string; type: string }> {
  return new Promise((res, rej) => {
    const r = request({ host: '127.0.0.1', port, path }, (resp) => {
      let body = '';
      resp.on('data', (c) => { body += c; });
      resp.on('end', () => res({ status: resp.statusCode ?? 0, body, type: String(resp.headers['content-type']) }));
    });
    r.on('error', rej);
    r.end();
  });
}

test('/metrics: Prometheus text on the internal port only; 404 on the public port', async () => {
  const srv = await startServer(testConfig({ port: 0, metricsPort: 0, staticDir: '' }));
  try {
    assert.ok(srv.metricsPort);
    assert.notEqual(srv.metricsPort, srv.port);
    const m = await get(srv.metricsPort!, '/metrics');
    assert.equal(m.status, 200);
    assert.match(m.type, /text\/plain; version=0\.0\.4/);
    for (const name of [
      'seal_race_rooms', 'seal_race_players', 'seal_race_racers', 'seal_race_sockets', 'seal_race_races_started_total',
      'seal_race_tick_late_ms_bucket', 'seal_race_tick_slips_total', 'seal_race_ws_messages_out_total', 'seal_race_ws_bytes_out_total',
      'seal_race_resyncs_total', 'seal_race_client_fps_avg_bucket', 'seal_race_client_rtt_ms_bucket', 'seal_race_client_rollbacks_bucket',
      'seal_race_event_loop_delay_p99_ms', 'seal_race_event_loop_utilization', 'seal_race_memory_bytes', 'seal_race_rooms_max',
      'seal_race_process_start_time_seconds',
    ]) assert.ok(m.body.includes(name), name);
    assert.equal((await get(srv.port, '/metrics')).status, 404, 'never on the public port');
    assert.equal((await get(srv.metricsPort!, '/')).status, 404);
  } finally {
    await srv.close();
  }
});

test('/metrics off when the port is null; the public /metrics is a 404 even with static files', async () => {
  const srv = await startServer(testConfig({ port: 0, metricsPort: null }));
  try {
    assert.equal(srv.metricsPort, null);
    assert.equal((await get(srv.port, '/metrics')).status, 404);
  } finally {
    await srv.close();
  }
});

test('idle server: the pump drops to once a second and wakes for a race', async () => {
  const srv = await startServer(testConfig({ port: 0 }));
  const m = srv.manager;
  let pumps = 0;
  const orig = m.pump.bind(m);
  m.pump = (now?: number) => { pumps++; orig(now); };
  try {
    await new Promise((r) => setTimeout(r, 1100));
    assert.ok(pumps <= 2, `idle pumps in ~1 s: ${pumps}`);
    // a race: the manager becomes active and the pump runs at tick resolution
    const { WebSocket } = await import('ws');
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
    await new Promise((r) => ws.once('open', r));
    const got: ServerMsg[] = [];
    ws.on('message', (d) => got.push(JSON.parse(d.toString()) as ServerMsg));
    ws.send(JSON.stringify({ t: 'create', v: PROTOCOL_VERSION, fp: simFingerprint(), name: 'Alpha', loadout: {} }));
    await new Promise((r) => setTimeout(r, 50));
    ws.send(JSON.stringify({ t: 'ready', ready: true }));
    ws.send(JSON.stringify({ t: 'start' }));
    await new Promise((r) => setTimeout(r, 50));
    const load = got.find((x) => x.t === 'raceLoad');
    assert.ok(load && load.t === 'raceLoad');
    ws.send(JSON.stringify({ t: 'loaded', race: load.race.id }));
    pumps = 0;
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(pumps > 50, `active pumps in 0.5 s: ${pumps}`);
    ws.close();
  } finally {
    await srv.close();
  }
});

test('settings: the bot count is an integer 0..9; the old boolean still parses', () => {
  const p = (o: unknown) => parseClientMsg(JSON.stringify(o));
  assert.deepEqual(p({ t: 'settings', bots: 3 }), { t: 'settings', bots: 3 });
  assert.deepEqual(p({ t: 'settings', bots: 0 }), { t: 'settings', bots: 0 });
  for (const bad of [-1, 10, 2.5, '3', null]) assert.equal(p({ t: 'settings', bots: bad }), null, `refused ${String(bad)}`);
  assert.deepEqual(p({ t: 'settings', fillBots: false }), { t: 'settings', fillBots: false });
});
