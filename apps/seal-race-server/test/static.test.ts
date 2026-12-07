/** Static serving of the built client, and the client IP behind a proxy. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { startServer, clientIp, isPrivatePeer } from '../src/server.ts';
import { testConfig } from './harness.ts';

function fixture(): string {
  const base = mkdtempSync(join(tmpdir(), 'seal-race-static-'));
  const dir = join(base, 'root');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  mkdirSync(join(dir, 'models'));
  mkdirSync(join(dir, 'textures', 'basis'), { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Seal Race</title>');
  writeFileSync(join(dir, 'assets', 'index-abc123.js'), 'console.log(1)');
  writeFileSync(join(dir, 'models', 'seal.glb'), Buffer.from([0x67, 0x6c, 0x54, 0x46]));
  writeFileSync(join(dir, 'textures', 'snow.ktx2'), Buffer.from([0xab, 0x4b]));
  writeFileSync(join(dir, 'textures', 'basis', 'basis_transcoder.wasm'), Buffer.from([0, 0x61, 0x73, 0x6d]));
  writeFileSync(join(dir, 'sw.js'), 'self.addEventListener("fetch", () => {});');
  writeFileSync(join(dir, '.env'), 'SECRET=1');
  writeFileSync(join(dir, '..', 'outside-seal-race.txt'), 'outside');
  return dir;
}

function get(port: number, path: string, method = 'GET', headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((res, rej) => {
    const r = request({ host: '127.0.0.1', port, path, method, headers }, (resp) => {
      let body = '';
      resp.on('data', (c) => { body += c; });
      resp.on('end', () => res({ status: resp.statusCode ?? 0, headers: resp.headers, body }));
    });
    r.on('error', rej);
    r.end();
  });
}

test('static: MIME, cache headers, SPA fallback, HEAD, 304, refusals', async () => {
  const dir = fixture();
  const srv = await startServer(testConfig({ port: 0, staticDir: dir }));
  const p = srv.port;
  try {
    const home = await get(p, '/');
    assert.equal(home.status, 200);
    assert.match(String(home.headers['content-type']), /text\/html/);
    assert.equal(home.headers['cache-control'], 'no-cache');
    const room = await get(p, '/?room=ABCDEFGHJK');
    assert.equal(room.status, 200);
    assert.equal(room.body, home.body, 'the invite link serves the app');
    const deep = await get(p, '/lobby/somewhere');
    assert.equal(deep.status, 200, 'SPA fallback for page routes');
    const js = await get(p, '/assets/index-abc123.js');
    assert.match(String(js.headers['content-type']), /text\/javascript/);
    assert.equal(js.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(js.headers['x-content-type-options'], 'nosniff');
    assert.equal((await get(p, '/models/seal.glb')).headers['content-type'], 'model/gltf-binary');
    assert.equal((await get(p, '/textures/snow.ktx2')).headers['content-type'], 'image/ktx2');
    const wasm = await get(p, '/textures/basis/basis_transcoder.wasm');
    assert.equal(wasm.headers['content-type'], 'application/wasm');
    assert.equal(wasm.headers['cache-control'], 'public, max-age=3600');
    const sw = await get(p, '/sw.js');
    assert.equal(sw.status, 200);
    assert.match(String(sw.headers['content-type']), /javascript/);
    assert.equal(sw.headers['cache-control'], 'no-cache', 'the service worker is never served from a stale cache');
    assert.equal((await get(p, '/sw.js?v=2')).headers['cache-control'], 'no-cache');
    const head = await get(p, '/models/seal.glb', 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.body, '');
    assert.equal(head.headers['content-length'], '4');
    const again = await get(p, '/models/seal.glb', 'GET', { 'if-none-match': String(head.headers.etag) });
    assert.equal(again.status, 304);
    assert.equal((await get(p, '/models/missing.glb')).status, 404, 'a missing asset is a 404, not the app');
    assert.equal((await get(p, '/.env')).status, 400, 'dotfiles refused');
    assert.equal((await get(p, '/../outside-seal-race.txt')).status !== 200, true);
    assert.equal((await get(p, '/%2e%2e/outside-seal-race.txt')).status, 400, 'encoded traversal refused');
    assert.equal((await get(p, '/assets/..%2f..%2foutside-seal-race.txt')).status, 400);
    assert.equal((await get(p, '/x%00.js')).status, 400);
    assert.equal((await get(p, '/', 'POST')).status, 405);
    const health = await get(p, '/health');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).ok, true);
  } finally {
    await srv.close();
  }
});

test('static: off unless a directory is configured', async () => {
  const srv = await startServer(testConfig({ port: 0, staticDir: '' }));
  try {
    assert.equal((await get(srv.port, '/')).status, 404);
  } finally {
    await srv.close();
  }
});

test('client IP: rightmost X-Forwarded-For hop, only from a private/loopback proxy', () => {
  assert.equal(clientIp('172.18.0.5', '203.0.113.9', true), '203.0.113.9', 'Caddy on the docker network');
  assert.equal(clientIp('172.18.0.5', '1.1.1.1, 203.0.113.9', true), '203.0.113.9', 'a forged left hop is ignored');
  assert.equal(clientIp('::ffff:127.0.0.1', '198.51.100.7', true), '198.51.100.7');
  assert.equal(clientIp('203.0.113.50', '1.2.3.4', true), '203.0.113.50', 'a public peer is never trusted');
  assert.equal(clientIp('172.18.0.5', '203.0.113.9', false), '172.18.0.5', 'trust off');
  assert.equal(clientIp('10.0.0.2', undefined, true), '10.0.0.2');
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.1', '192.168.1.1', '::1', 'fd00::1', '::ffff:10.0.0.1']) assert.ok(isPrivatePeer(ip), ip);
  for (const ip of ['172.32.0.1', '8.8.8.8', '2001:db8::1', '::ffff:8.8.8.8']) assert.ok(!isPrivatePeer(ip), ip);
});
