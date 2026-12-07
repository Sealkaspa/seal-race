/**
 * The per-scene model lists (src/render/models/manifest.ts) only name files that exist: a name without its
 * public/models/<name>.glb would quietly draw the code placeholder (or, for the Glacier landmarks, the old stone
 * arch and nothing else). The build checks the other half (vite.config.ts `raceSceneCheck`): the race chunk
 * still carries the Glacier dressing, landmarks and finish.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/render/models/manifest.ts', import.meta.url), 'utf8');
const models = (name: string) => existsSync(new URL(`../public/models/${name}.glb`, import.meta.url));

/** The quoted names inside the source text between `start` and the first line that is exactly `end`. */
function namesIn(start: string, end: string): string[] {
  const at = src.indexOf(start);
  assert.ok(at >= 0, `manifest.ts: ${start} not found`);
  const close = src.indexOf(end, at);
  const block = src.slice(at + start.length, close).replace(/\/\/.*$/gm, '');
  return [...block.matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]!).filter((n) => n !== 'glacier-run' && n !== 'ice-canyon');
}

test('every model a scene waits for has its GLB', () => {
  const lists = {
    LOBBY_MODELS: namesIn('LOBBY_MODELS: readonly string[] = [', '];'),
    RACE_COMMON: namesIn('const RACE_COMMON = [', '\n];'),
    TRACK_MODELS: namesIn('TRACK_MODELS: Record<TrackId, readonly string[]> = {', '\n};'),
    TRACK_DIRECT: namesIn('TRACK_DIRECT: Record<TrackId, readonly string[]> = {', '\n};'),
  };
  for (const [list, names] of Object.entries(lists)) {
    assert.ok(names.length > 0, `${list} parsed empty`);
    const missing = names.filter((n) => !models(n));
    assert.deepEqual(missing, [], `${list} names models with no public/models/<name>.glb`);
  }
});

test("Glacier Run waits for the landmark set", () => {
  const glacier = namesIn("'glacier-run': [", '\n  ],');
  for (const n of ['glacier-ice-arch', 'ice-grandstand', 'glacier-crystal-a', 'glacier-crystal-b', 'glacier-seal-statue', 'glacier-signpost',
    'glacier-arrow-sign', 'glacier-fish-barrel', 'glacier-lighthouse', 'glacier-orca', 'glacier-puffin', 'glacier-ice-waterfall']) {
    assert.ok(glacier.includes(n), `TRACK_MODELS['glacier-run'] lacks ${n}`);
  }
});

test("Ice Canyon waits for the canyon set and the Glacier furniture it reuses", () => {
  const canyon = namesIn("'ice-canyon': [", '\n  ],');
  for (const n of ['canyon-crystal-arch', 'canyon-rope-bridge', 'canyon-shipwreck', 'glacier-seal-statue', 'glacier-signpost', 'glacier-arrow-sign',
    'glacier-fish-barrel', 'glacier-crystal-a', 'glacier-crystal-b', 'glacier-puffin']) {
    assert.ok(canyon.includes(n) && canyon.includes(`${n}-lod1`), `TRACK_MODELS['ice-canyon'] lacks ${n} or its LOD`);
  }
  assert.ok(canyon.includes('canyon-ice-platform') && canyon.includes('canyon-ice-platform-lod1') && canyon.includes('canyon-narwhal'));
});
