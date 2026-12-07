/**
 * Static files for the built client (production: one origin serves the page,
 * its assets and /ws). GET/HEAD only; paths are resolved inside the root and
 * never outside it; dotfiles are refused.
 *
 * Caching: index.html (and the SPA fallback for `/?room=`) is `no-cache`; Vite's
 * hashed files under /assets/ are immutable for a year; the service worker
 * (`/sw.js`) is `no-cache` too, so a deploy's new worker is seen at once;
 * everything else (models, textures: stable names) revalidates hourly with an ETag.
 */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';

const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.ktx2': 'image/ktx2',
  '.basis': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.hdr': 'application/octet-stream',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
};

export interface StaticOptions {
  /** Extra headers on every static response (e.g. a CSP for local checks). */
  headers?: Readonly<Record<string, string>>;
}

export function createStaticHandler(rootDir: string, opts: StaticOptions = {}) {
  const root = resolve(rootDir);
  const index = join(root, 'index.html');

  /** Absolute file path for a URL path, or null when it would leave the root or is not allowed. */
  function locate(urlPath: string): string | null {
    let p: string;
    try {
      p = decodeURIComponent(urlPath);
    } catch {
      return null;
    }
    if (p.includes('\0') || p.includes('\\')) return null;
    const parts = p.split('/').filter((s) => s.length > 0);
    if (parts.some((s) => s === '..' || s.startsWith('.'))) return null;
    const file = resolve(root, ...parts);
    if (file !== root && !file.startsWith(root + sep)) return null;
    return file;
  }

  async function send(req: IncomingMessage, res: ServerResponse, file: string, cache: string): Promise<boolean> {
    let st;
    try {
      st = await stat(file);
    } catch {
      return false;
    }
    if (!st.isFile()) return false;
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers: Record<string, string> = {
      'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': cache,
      etag,
      'last-modified': st.mtime.toUTCString(),
      'x-content-type-options': 'nosniff',
      ...opts.headers,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      res.end();
      return true;
    }
    headers['content-length'] = String(st.size);
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return true;
    }
    const stream = createReadStream(file);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return true;
  }

  /** Serve a request; returns false when it was not a static GET/HEAD (caller answers). */
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain' });
      res.end('method not allowed');
      return true;
    }
    const urlPath = (req.url ?? '/').split('?')[0]!.split('#')[0]!;
    if (urlPath === '/' || urlPath === '/index.html') return send(req, res, index, 'no-cache');
    const file = locate(urlPath);
    if (file === null) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('bad path');
      return true;
    }
    const immutable = urlPath.startsWith('/assets/');
    // the service worker lists this build's files; an hour-old copy would keep the old build
    const cache = urlPath === '/sw.js' ? 'no-cache' : immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=3600';
    if (await send(req, res, file, cache)) return true;
    // SPA fallback: a page route (no file extension) gets the app; a missing asset is a 404
    if (extname(urlPath) === '') return send(req, res, index, 'no-cache');
    return false;
  };
}
