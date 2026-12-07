/**
 * HTTP + WebSocket front door: origin and per-IP checks, frame size and
 * message-rate limits, JSON parsing, heartbeats. Everything else is RoomManager.
 */
import { createServer } from 'node:http';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type { Server } from 'node:http';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { MAX_CLIENT_FRAME, WS_PATH } from '@kasseal/seal-race-net';
import type { ServerMsg } from '@kasseal/seal-race-net';
import type { ServerConfig } from './config.ts';
import { TokenBucket } from './limits.ts';
import { RoomManager } from './rooms.ts';
import type { Conn } from './rooms.ts';
import { parseClientMsg } from './validate.ts';
import { createStaticHandler } from './static.ts';
import { loadIdentityConfig } from './identity/config.ts'; // IDENTITY
import { Identity } from './identity/service.ts'; // IDENTITY
import { createChainGame } from './identity/chain/index.ts'; // CHAIN
import { loadChainConfig } from './identity/chain/config.ts'; // CHAIN

/** Pump period while a race is loading or running (tick resolution). */
const PUMP_MS = 4;
/** Pump period with no race anywhere: only expiry, the reconnect grace and sweeps. */
const IDLE_PUMP_MS = 1000;
const HEARTBEAT_MS = 15_000;
/** A socket whose send buffer grows past this is too slow to keep up with a race. */
const MAX_BUFFERED = 1 << 20;

export interface RunningServer {
  http: Server;
  manager: RoomManager;
  port: number;
  /** Port of the internal metrics listener, or null. */
  metricsPort: number | null;
  close(): Promise<void>;
}

/** Loopback or private (RFC 1918 / ULA / link-local) address: a proxy we may trust. */
export function isPrivatePeer(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  if (a === '::1') return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(a);
  if (m) {
    const x = Number(m[1]), y = Number(m[2]);
    return x === 127 || x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254);
  }
  const lower = a.toLowerCase();
  return lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:');
}

/**
 * The client's IP. Behind a trusted proxy it is the RIGHTMOST X-Forwarded-For
 * hop: the address the proxy itself saw (anything left of it is client-supplied
 * and could be forged).
 */
export function clientIp(peer: string | undefined, xff: string | string[] | undefined, trustProxy: boolean): string {
  const p = peer ?? 'unknown';
  if (trustProxy && isPrivatePeer(peer) && xff !== undefined) {
    const joined = Array.isArray(xff) ? xff.join(',') : xff;
    const hops = joined.split(',').map((s) => s.trim()).filter(Boolean);
    const last = hops[hops.length - 1];
    if (last && last.length <= 64) return last;
  }
  return p;
}

function originAllowed(origin: string | undefined, cfg: ServerConfig): boolean {
  if (origin === undefined || origin === '') return cfg.allowNoOrigin;
  if (cfg.allowedOrigins.length > 0) return cfg.allowedOrigins.includes(origin);
  try {
    const h = new URL(origin).hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
  } catch {
    return false;
  }
}

export function startServer(cfgIn: ServerConfig, log: (line: string) => void = () => {}, identityIn?: Identity | null): Promise<RunningServer> {
  const clock = () => performance.now();
  // CHAIN: with chat on chain, the chat refill is at least SEAL_RACE_CHAT_CHAIN_REFILL_MS (burst 3, then 1 per 2 s)
  let cfg = cfgIn;
  if (identityIn === undefined) {
    const idOn = (process.env.SEAL_RACE_KASPA_NETWORK ?? '').trim() !== '';
    const cc = loadChainConfig(process.env, idOn);
    if (cc.chatOnChain) cfg = { ...cfg, chat: { ...cfg.chat, refillMs: Math.max(cfg.chat.refillMs, cc.chatRefillMs) } };
  }
  const manager = new RoomManager(cfg, clock);
  // IDENTITY: Kaspa sign-in, leaderboards and the shop, on only with SEAL_RACE_KASPA_NETWORK (or one passed in by a test)
  const idCfg = identityIn === undefined ? loadIdentityConfig() : null;
  const identity = identityIn !== undefined ? identityIn : idCfg?.enabled ? new Identity(idCfg, cfg.allowedOrigins) : null;
  if (identity) {
    manager.identity = identity;
    identity.onName = (address, shown) => manager.identityName(address, shown.name);
    // CHAIN: Race on Kaspa, only when one of its switches is on (all off by default); a test may pass one in
    if (identity.chain) manager.attachChain(identity.chain);
    else if (identityIn === undefined && idCfg) {
      const game = createChainGame(idCfg, identity.store, (l) => log(l), manager.metrics.registry);
      if (game) {
        identity.chain = game;
        manager.attachChain(game);
        game.start();
      }
    }
    // the Shop claim retry and the daily database snapshot (production only: a test passes its own identity)
    if (identityIn === undefined) identity.startJobs((l) => log(l));
  }
  const metrics = manager.metrics;
  const perIp = new Map<string, number>();
  let sockets = 0;
  const started = Date.now() / 1000;
  const eld = monitorEventLoopDelay({ resolution: 10 });
  eld.enable();
  let elu = performance.eventLoopUtilization();
  const startGauge = metrics.registry.gauge('seal_race_process_start_time_seconds', 'Unix time the server process started.');
  startGauge.set(Math.round(started));

  /** Prometheus text for the internal listener. */
  function renderMetrics(): string {
    manager.collect();
    metrics.sockets.set(sockets);
    const now = performance.eventLoopUtilization();
    metrics.elu.set(Math.round(performance.eventLoopUtilization(now, elu).utilization * 1000) / 1000);
    elu = now;
    metrics.eldP99.set(Math.round(eld.percentile(99) / 1e4) / 100);
    eld.reset();
    const mem = process.memoryUsage();
    metrics.memory.set(mem.rss, { kind: 'rss' });
    metrics.memory.set(mem.heapUsed, { kind: 'heap_used' });
    return metrics.registry.render();
  }

  const serveStatic = cfg.staticDir ? createStaticHandler(cfg.staticDir, cfg.csp ? { headers: { 'content-security-policy': cfg.csp } } : {}) : null;
  const http = createServer((req, res) => {
    if ((req.url ?? '').split('?')[0] === '/health') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, rooms: manager.rooms.size, players: manager.playerCount }));
      return;
    }
    // the menu's "N racing now" (public, cached): counts only, no codes, no names
    if ((req.url ?? '').split('?')[0] === '/stats' && (req.method === 'GET' || req.method === 'HEAD')) {
      const body = JSON.stringify(manager.stats(clock()));
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': `public, max-age=${Math.max(1, Math.round(cfg.pub.statsCacheMs / 1000))}` });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    // metrics live on the internal listener only; never on the public port (no SPA fallback either)
    if ((req.url ?? '').split('?')[0] === '/metrics') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    // SHARE: /r/<code> and /f/<code> (link preview bots get the card tags, people go into the game)
    const p0 = (req.url ?? '').split('?')[0] ?? '';
    if (identity && (p0.startsWith('/r/') || p0.startsWith('/f/'))) {
      const ip = clientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'], cfg.trustProxy);
      identity.share.http(req, res, ip).then((done) => {
        if (!done && !res.headersSent) { res.writeHead(302, { location: '/' }); res.end(); }
      }).catch((e: unknown) => {
        log(`share error: ${(e as Error).message}`);
        if (!res.headersSent) { res.writeHead(500); res.end(); }
      });
      return;
    }
    // IDENTITY: /play/* (sign-in, leaderboard, shop, tx status)
    if (identity && (req.url ?? '').startsWith('/play/')) {
      const ip = clientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'], cfg.trustProxy);
      identity.http(req, res, ip).catch((e: unknown) => {
        log(`identity error: ${(e as Error).message}`);
        if (!res.headersSent) { res.writeHead(500); res.end(); }
      });
      return;
    }
    const notFound = () => {
      if (res.headersSent) return;
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    };
    if (!serveStatic) return notFound();
    serveStatic(req, res).then((done) => { if (!done) notFound(); }).catch((e: unknown) => {
      log(`static error: ${(e as Error).message}`);
      if (!res.headersSent) { res.writeHead(500); res.end(); } else res.destroy();
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_FRAME, perMessageDeflate: false });

  http.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0];
    const ip = clientIp(req.socket.remoteAddress, req.headers['x-forwarded-for'], cfg.trustProxy);
    const reject = (code: number, text: string) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (path !== WS_PATH) return reject(404, 'Not Found');
    if (!originAllowed(req.headers.origin, cfg)) return reject(403, 'Forbidden');
    if ((perIp.get(ip) ?? 0) >= cfg.maxConnsPerIp) return reject(429, 'Too Many Requests');
    wss.handleUpgrade(req, socket, head, (ws) => onSocket(ws, ip));
  });

  function onSocket(ws: WebSocket, ip: string): void {
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
    sockets++;
    const bucket = new TokenBucket(cfg.msgBurst, 1000 / cfg.msgPerSec, clock());
    let alive = true;
    let limitedNotes = 0;
    const sendText = (text: string, type: ServerMsg['t']) => {
      if (ws.readyState !== ws.OPEN) return;
      if (ws.bufferedAmount > MAX_BUFFERED) {
        metrics.socketsTerminated.inc(1, { reason: 'slow' });
        ws.terminate();
        return;
      }
      ws.send(text);
      metrics.msgsOut.inc(1, { type });
      metrics.bytesOut.inc(text.length);
    };
    const conn: Conn = {
      ip,
      send(msg: ServerMsg) {
        sendText(JSON.stringify(msg), msg.t);
      },
      sendText,
    };
    ws.on('pong', () => { alive = true; });
    const beat = setInterval(() => {
      if (!alive) { metrics.socketsTerminated.inc(1, { reason: 'heartbeat' }); ws.terminate(); return; }
      alive = false;
      ws.ping();
    }, HEARTBEAT_MS);
    ws.on('message', (data, isBinary) => {
      if (isBinary) { ws.close(1003, 'text only'); return; }
      const text = data.toString();
      metrics.msgsIn.inc();
      metrics.bytesIn.inc(text.length);
      if (!bucket.take(clock())) {
        metrics.rateLimited.inc(1, { kind: 'messages' });
        if (limitedNotes++ < 3) conn.send({ t: 'error', code: 'rate-limited' });
        return;
      }
      const msg = parseClientMsg(text);
      if (!msg) { conn.send({ t: 'error', code: 'bad-request' }); return; }
      try {
        manager.handle(conn, msg);
      } catch (e) {
        log(`handler error: ${(e as Error).message}`);
        conn.send({ t: 'error', code: 'bad-request' });
      }
      // a race may just have been asked for: go back to tick resolution at once; a public-room
      // timer may have moved up (Start now, a full room): wake for it
      if (pumpSlow) wantPump(manager.active ? 0 : manager.wakeIn(clock()));
    });
    ws.on('close', () => {
      sockets--;
      clearInterval(beat);
      const n = (perIp.get(ip) ?? 1) - 1;
      if (n <= 0) perIp.delete(ip);
      else perIp.set(ip, n);
      manager.disconnect(conn);
    });
    ws.on('error', () => ws.terminate());
  }

  // The pump runs every 4 ms while any race is loading or running, and once a
  // second otherwise (no idle CPU), or sooner when a public
  // room's timer (lock, vote, start) is due.
  let pumpTimer: ReturnType<typeof setTimeout> | undefined;
  let pumpSlow = true;
  let pumpDueAt = Infinity;
  let closed = false;
  function schedulePump(delay: number): void {
    clearTimeout(pumpTimer);
    if (closed) return;
    pumpSlow = delay > PUMP_MS;
    pumpDueAt = clock() + delay;
    pumpTimer = setTimeout(runPump, delay);
  }
  /** Run the pump within `delay` ms (never later than already planned). */
  function wantPump(delay: number): void {
    const d = Math.max(0, Math.min(IDLE_PUMP_MS, delay));
    if (clock() + d < pumpDueAt - 1) schedulePump(d);
  }
  function runPump(): void {
    const t0 = performance.now();
    try {
      manager.pump(clock());
    } catch (e) {
      log(`pump error: ${(e as Error).stack ?? e}`);
    }
    if (manager.active) metrics.pumpMs.observe(performance.now() - t0);
    schedulePump(manager.active ? PUMP_MS : Math.max(PUMP_MS, Math.min(IDLE_PUMP_MS, Math.ceil(manager.wakeIn(clock())))));
  }
  schedulePump(IDLE_PUMP_MS);

  // the internal metrics listener (same host setting; docker networks only, never proxied)
  const metricsHttp = cfg.metricsPort === null ? null : createServer((req, res) => {
    if ((req.url ?? '').split('?')[0] === '/metrics' && (req.method === 'GET' || req.method === 'HEAD')) {
      const body = renderMetrics();
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  const listen = (srv: Server, port: number) => new Promise<number>((res, rej) => {
    srv.once('error', rej);
    srv.listen(port, cfg.host, () => {
      const addr = srv.address();
      res(typeof addr === 'object' && addr ? addr.port : port);
    });
  });

  return (async () => {
    const port = await listen(http, cfg.port);
    const metricsPort = metricsHttp && cfg.metricsPort !== null ? await listen(metricsHttp, cfg.metricsPort) : null;
    return {
      http,
      manager,
      port,
      metricsPort,
      close: () => new Promise<void>((done) => {
        closed = true;
        clearTimeout(pumpTimer);
        eld.disable();
        manager.shutdown();
        for (const c of wss.clients) c.terminate();
        wss.close();
        metricsHttp?.close();
        identity?.chain?.stop(); // CHAIN
        if (identityIn === undefined) identity?.close(); // IDENTITY
        http.close(() => done());
      }),
    };
  })();
}
