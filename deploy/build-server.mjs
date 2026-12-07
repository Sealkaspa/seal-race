// Bundle the game server (TypeScript + workspace packages + ws) into one ESM
// file for the runtime image: no type stripping, no node_modules at runtime.
// Uses the rolldown that ships with the client's Vite (no extra dependency).
//   node deploy/build-server.mjs [outFile]
import { cpSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const out = resolve(process.argv[2] ?? resolve(root, 'deploy/.out/server.mjs'));

const fromClient = createRequire(resolve(root, 'apps/seal-race/package.json'));
const fromVite = createRequire(fromClient.resolve('vite/package.json'));
const { build } = await import(pathToFileURL(fromVite.resolve('rolldown')).href);

await build({
  input: resolve(root, 'apps/seal-race-server/src/main.ts'),
  platform: 'node',
  cwd: resolve(root, 'apps/seal-race-server'),
  // ws loads these native speed-ups only if present
  external: ['bufferutil', 'utf-8-validate'],
  output: { file: out, format: 'esm', codeSplitting: false, minify: false },
  logLevel: 'warn',
});
// SHARE: the share card renderer's thread (src/share/render.ts finds `og-worker.mjs` beside the server), and what it
// draws with: the fonts and art (apps/seal-race-server/assets/og) and resvg's WebAssembly, in `og/` beside it
const outDir = dirname(out);
await build({
  input: resolve(root, 'apps/seal-race-server/src/share/renderWorker.ts'),
  platform: 'node',
  cwd: resolve(root, 'apps/seal-race-server'),
  output: { file: resolve(outDir, 'og-worker.mjs'), format: 'esm', codeSplitting: false, minify: false },
  logLevel: 'warn',
});
mkdirSync(resolve(outDir, 'og'), { recursive: true });
cpSync(resolve(root, 'apps/seal-race-server/assets/og'), resolve(outDir, 'og'), { recursive: true });
const fromServer = createRequire(resolve(root, 'apps/seal-race-server/package.json'));
cpSync(fromServer.resolve('@resvg/resvg-wasm/index_bg.wasm'), resolve(outDir, 'og/resvg.wasm'));
console.log(`server bundle: ${out} (+ og-worker.mjs, og/)`);
