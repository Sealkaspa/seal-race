import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const MODELS_DIR = fileURLToPath(new URL('./public/models', import.meta.url));
const MODELS_LOW_DIR = fileURLToPath(new URL('./public/models-low', import.meta.url));
const MODELS_FIRST_DIR = fileURLToPath(new URL('./public/models-first', import.meta.url));
const TEXTURES_LOW_DIR = fileURLToPath(new URL('./public/textures-low', import.meta.url));
const VIRTUAL = 'virtual:model-manifest';
const RESOLVED = '\0' + VIRTUAL;

/**
 * Lists the GLBs in public/models/ as a virtual module, so the ModelLibrary
 * knows which models have real files (drop in a GLB = it is used; no code
 * change, no failed requests for missing ones). The dev server reloads when a
 * file is added or removed.
 */
function modelManifest(): Plugin {
  const scanDir = (dir: string, ext: string) => {
    try {
      return readdirSync(dir).filter((f) => f.endsWith(ext)).map((f) => f.slice(0, -ext.length)).sort();
    } catch {
      return [];
    }
  };
  const scan = () => scanDir(MODELS_DIR, '.glb');
  return {
    name: 'seal-race-model-manifest',
    resolveId: (id) => (id === VIRTUAL ? RESOLVED : null),
    // lowModels / lowTextures: the LOW asset set (scripts/build-low.mjs), see src/render/assets.ts
    load: (id) => (id === RESOLVED
      ? `export default ${JSON.stringify(scan())};\nexport const lowModels = ${JSON.stringify(scanDir(MODELS_LOW_DIR, '.glb'))};\nexport const firstModels = ${JSON.stringify(scanDir(MODELS_FIRST_DIR, '.glb'))};\nexport const lowTextures = ${JSON.stringify(scanDir(TEXTURES_LOW_DIR, '.ktx2'))};`
      : null),
    configureServer(server) {
      server.watcher.add(MODELS_DIR);
      const onChange = (file: string) => {
        if (!file.startsWith(MODELS_DIR) || !file.endsWith('.glb')) return;
        const mod = server.moduleGraph.getModuleById(RESOLVED);
        if (mod) server.moduleGraph.invalidateModule(mod);
        server.ws.send({ type: 'full-reload' });
      };
      server.watcher.on('add', onChange);
      server.watcher.on('unlink', onChange);
    },
  };
}

const PUBLIC_DIR = fileURLToPath(new URL('./public', import.meta.url));
const ASSET_URLS = 'virtual:asset-urls';
const ASSET_URLS_RESOLVED = '\0' + ASSET_URLS;
/** public/ folders whose files the game loads by name (through src/render/assets.ts `assetUrl`). */
const HASHED_DIRS = ['models', 'models-low', 'models-first', 'textures', 'textures-low', 'backdrop', 'brand', 'ui'];

/**
 * Content-hashed copies of the game's static files. In a build every file in
 * public/{models,textures,backdrop,brand,ui} is also written to
 * /assets/<dir>/<name>-<hash>.<ext> (the Basis transcoder pair as
 * /assets/basis-<hash>/, since KTX2Loader needs their fixed names), and
 * `virtual:asset-urls` maps 'models/igloo.glb' -> 'assets/models/igloo-1a2b3c4d.glb'.
 * Files under /assets/ are served `immutable` (seal-race-server static.ts),
 * so a deploy that changes a model changes its URL. In dev the map is empty
 * and the plain public/ paths are used. The unhashed copies still ship (for
 * anything outside the game that links them) but the game no longer loads them.
 */
function hashedPublicAssets(): Plugin {
  let build = false;
  const map: Record<string, string> = {};
  const files: { fileName: string; src: string }[] = [];
  const hash = (buf: Buffer) => createHash('sha256').update(buf).digest('hex').slice(0, 10);
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return f.startsWith('.') ? [] : statSync(p).isDirectory() ? walk(p) : [p];
  });
  return {
    name: 'seal-race-hashed-public-assets',
    configResolved(c) {
      build = c.command === 'build';
      if (!build) return;
      for (const d of HASHED_DIRS) {
        let list: string[] = [];
        try { list = walk(join(PUBLIC_DIR, d)); } catch { continue; }
        // the Basis transcoder: one hashed folder for the .js + .wasm pair
        const basis = list.filter((p) => relative(PUBLIC_DIR, p).startsWith('textures/basis/'));
        if (basis.length) {
          const h = hash(Buffer.concat(basis.map((p) => readFileSync(p))));
          map['textures/basis/'] = `assets/basis-${h}/`;
          for (const p of basis) files.push({ fileName: `assets/basis-${h}/${p.split('/').pop()}`, src: p });
        }
        for (const p of list) {
          const rel = relative(PUBLIC_DIR, p).split('\\').join('/');
          if (rel.startsWith('textures/basis/')) continue;
          const m = rel.match(/^(.*)\.([^./]+)$/);
          const out = m ? `assets/${m[1]}-${hash(readFileSync(p))}.${m[2]}` : `assets/${rel}`;
          map[rel] = out;
          files.push({ fileName: out, src: p });
        }
      }
    },
    resolveId: (id) => (id === ASSET_URLS ? ASSET_URLS_RESOLVED : null),
    load: (id) => (id === ASSET_URLS_RESOLVED ? `export default ${JSON.stringify(build ? map : {})};` : null),
    generateBundle() {
      for (const f of files) this.emitFile({ type: 'asset', fileName: f.fileName, source: readFileSync(f.src) });
    },
  };
}

/**
 * The service worker: `sw.js` at the site root,
 * written at build time with this build's id and the list of its files under
 * /assets/. It serves /assets/ cache-first (those names are content-hashed and
 * immutable) and passes everything else through: index.html, /ws, the API and
 * sw.js itself always come from the network. On activation it deletes cached
 * files that this build no longer lists (unchanged files stay cached across
 * deploys) and any cache of another name. Registered from src/main.tsx in
 * production builds only (`updateViaCache: 'none'`, so a new deploy's sw.js
 * is seen on the next visit regardless of HTTP caching).
 */
function serviceWorker(): Plugin {
  let base = '/';
  return {
    name: 'seal-race-service-worker',
    apply: 'build',
    configResolved(c) { base = c.base; },
    generateBundle(_o, bundle) {
      const files = Object.keys(bundle).filter((f) => f.startsWith('assets/')).sort();
      const build = createHash('sha256').update(files.join('\n')).digest('hex').slice(0, 12);
      const src = `/* Seal Race service worker, build ${build} (written by vite.config.ts) */
const BUILD = ${JSON.stringify(build)};
const BASE = ${JSON.stringify(base)};
const CACHE = 'seal-race-assets-v1';
const FILES = new Set(${JSON.stringify(files.map((f) => base + f))});
self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    const c = await caches.open(CACHE);
    for (const req of await c.keys()) if (!FILES.has(new URL(req.url).pathname)) await c.delete(req);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', (e) => {
  const r = e.request;
  if (r.method !== 'GET' || r.headers.has('range')) return;
  const u = new URL(r.url);
  if (u.origin !== self.location.origin || !u.pathname.startsWith(BASE + 'assets/')) return;
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const hit = await c.match(r, { ignoreVary: true, ignoreSearch: true });
    if (hit) return hit;
    const res = await fetch(r);
    if (res.ok && res.type === 'basic' && FILES.has(u.pathname)) c.put(r, res.clone()).catch(() => {});
    return res;
  })());
});
self.addEventListener('message', (e) => { if (e.data === 'build') e.source?.postMessage({ build: BUILD }); });
`;
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: src });
    },
  };
}

// art-reference/ holds concept images for artists only; nothing imports it,
// so it never reaches the bundle.
export default defineConfig({
  plugins: [react(), modelManifest(), hashedPublicAssets(), serviceWorker(), raceSceneCheck(), fitLabDev()],
  // /ws goes to the Seal Race game server (apps/seal-race-server), so the page
  // uses a same-origin WebSocket; SEAL_RACE_SERVER overrides the target
  server: {
    host: '127.0.0.1',
    port: 5199,
    strictPort: true,
    // NET: the game server's socket and its public /stats (Quick Race "N racing now")
    proxy: {
      '/ws': { target: process.env.SEAL_RACE_SERVER ?? 'http://127.0.0.1:5288', ws: true, xfwd: true },
      '/stats': { target: process.env.SEAL_RACE_SERVER ?? 'http://127.0.0.1:5288', xfwd: true },
      '/play': { target: process.env.SEAL_RACE_SERVER ?? 'http://127.0.0.1:5288', xfwd: true }, // IDENTITY: sign-in, leaderboard, shop
      // SHARE: share links (/r/<code>, /f/<code>): link preview bots get the card tags, people come back to the game
      '^/[rf]/[A-Za-z0-9]+$': { target: process.env.SEAL_RACE_SERVER ?? 'http://127.0.0.1:5288', xfwd: true },
    },
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 1500,
    // vendor chunks change only when a dependency does, so a deploy of the
    // game alone keeps them cached; the race is a lazy chunk (App.tsx)
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-three', test: /node_modules[\\/]\.pnpm[\\/]three@/, priority: 40 },
            // n8ao is not in here: PostFX.tsx imports it only on the tiers with AO (High, Ultra), so it stays
            // its own lazy chunk and LOW / MEDIUM never download it
            { name: 'vendor-post', test: /node_modules[\\/]\.pnpm[\\/]postprocessing@/, priority: 30 },
            { name: 'vendor-react', test: /node_modules[\\/]\.pnpm[\\/](react|react-dom|scheduler|react-reconciler|@react-three[+\\/]|its-fine|zustand|suspend-react)/, priority: 20 },
          ],
        },
      },
    },
  },
});

/**
 * Build-time check: the race code still carries Glacier Run's dressing, landmarks and finish (the models).
 * A refactor that drops or tree-shakes them would otherwise only show as the old stone arch in a play test.
 */
function raceSceneCheck(): Plugin {
  const GROUPS = ['glacier-dressing', 'glacier-landmarks', 'glacier-finish'];
  return {
    name: 'seal-race-scene-check',
    apply: 'build',
    generateBundle(_o, bundle) {
      const code = Object.values(bundle).map((c) => (c.type === 'chunk' ? c.code : '')).join('\n');
      const missing = GROUPS.filter((g) => !code.includes(g));
      if (missing.length) this.error(`race scene check: no ${missing.join(', ')} in the bundle (Glacier Run would draw without the models)`);
    },
  };
}

/** Dev only: the Fit Lab's Export sheet (apps/seal-race/.fitlab/*.png). */
function fitLabDev(): Plugin {
  return {
    name: 'seal-race-fitlab',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.method !== 'POST' || !req.url?.startsWith('/__fitlab/')) { next(); return; }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = Buffer.concat(chunks).toString('utf8');
        const fs = await import('node:fs');
        const path = await import('node:path');
        if (req.url.startsWith('/__fitlab/sheet')) {
          const name = (new URL(req.url, 'http://x').searchParams.get('name') ?? 'sheet').replace(/[^a-z0-9+_-]/gi, '_');
          const dir = path.resolve(__dirname, '.fitlab');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from(body.replace(/^data:image\/png;base64,/, ''), 'base64'));
        } else if (req.url.startsWith('/__fitlab/icon')) {
          // the Shop grid's static item icons (public/ui/shop/<name>.webp)
          const name = (new URL(req.url, 'http://x').searchParams.get('name') ?? 'icon').replace(/[^a-z0-9_-]/gi, '_');
          const dir = path.resolve(__dirname, 'public/ui/shop');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, `${name}.webp`), Buffer.from(body.replace(/^data:image\/webp;base64,/, ''), 'base64'));
        } else if (req.url.startsWith('/__fitlab/card')) {
          // the share cards' seal and item layers (/cardart.html), drawn by the game server (assets/og/seal/<name>.png)
          const name = (new URL(req.url, 'http://x').searchParams.get('name') ?? 'card').replace(/[^a-z0-9_-]/gi, '_');
          const dir = path.resolve(__dirname, '../seal-race-server/assets/og/seal');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from(body.replace(/^data:image\/png;base64,/, ''), 'base64'));
        }
        res.statusCode = 204; res.end();
      });
    },
  };
}
