/** The quality profile table (look/profile.ts): tier invariants, the old High/Medium values, knob classes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTANT_KEYS, PROFILES, REBUILD_KEYS, TIERS } from '../src/render/look/profile.ts';
import type { QualityProfile } from '../src/render/look/profile.ts';

test('every tier has every knob, each knob in exactly one class', () => {
  const keys = new Set<string>([...REBUILD_KEYS, ...INSTANT_KEYS]);
  assert.equal(keys.size, REBUILD_KEYS.length + INSTANT_KEYS.length, 'a knob is in both classes');
  for (const t of TIERS) {
    const p = PROFILES[t];
    assert.equal(p.tier, t);
    for (const k of Object.keys(p)) if (k !== 'tier') assert.ok(keys.has(k), `${t}.${k} has no class`);
    for (const k of keys) assert.ok(k in p, `${t} lacks ${k}`);
  }
});

const UP: (keyof QualityProfile)[] = [
  'dprMax', 'bloomLevels', 'shadowMap', 'particles', 'sprayRate', 'speedLines', 'shaftCards', 'lodScale', 'fogFarScale', 'chunkAhead',
  'snowNear', 'snowFar', 'windStreaks', 'birds', 'mistBands', 'sealLodDist', 'heroSeals', 'crowdNear', 'crowdDrawDist', 'dagRivals',
  'dagPerSeat', 'propDensity', 'cloudOctaves', 'msaa', 'scaleMin', 'drawBudget',
];
test('numeric knobs never decrease from LOW to ULTRA', () => {
  for (const k of UP) {
    for (let i = 1; i < TIERS.length; i++) {
      const a = PROFILES[TIERS[i - 1]!][k] as number, b = PROFILES[TIERS[i]!][k] as number;
      assert.ok(b >= a, `${k}: ${TIERS[i - 1]} ${a} > ${TIERS[i]} ${b}`);
    }
  }
  // update periods (frames): never longer on a higher tier; the HUD rate (0 = every frame) never lower
  for (let i = 1; i < TIERS.length; i++) {
    const a = PROFILES[TIERS[i - 1]!], b = PROFILES[TIERS[i]!];
    assert.ok(b.sealReposeEvery <= a.sealReposeEvery && b.lodResortEvery <= a.lodResortEvery, `periods ${a.tier} → ${b.tier}`);
    assert.ok((b.hudHz || Infinity) >= (a.hudHz || Infinity), `hudHz ${a.tier} → ${b.tier}`);
  }
});

test('HIGH and MEDIUM keep the values of the old two-tier table', () => {
  const old = {
    high: { dprScale: 1, dprMax: 1.5, transmission: false, ao: true, msaa: 4, bloomLevels: 6, shadowMap: 1024, particles: 2400, sprayRate: 1, speedLines: 64, shaftMotes: true },
    medium: { dprScale: 0.75, dprMax: 1.25, transmission: false, ao: false, msaa: 0, bloomLevels: 4, shadowMap: 0, particles: 900, sprayRate: 0.55, speedLines: 40, shaftMotes: false },
  } as const;
  for (const t of ['high', 'medium'] as const) for (const [k, v] of Object.entries(old[t])) assert.equal(PROFILES[t][k as keyof QualityProfile], v, `${t}.${k}`);
  // old sky table
  assert.deepEqual([PROFILES.high.cloudOctaves, PROFILES.high.snowNear, PROFILES.high.snowFar, PROFILES.high.windStreaks, PROFILES.high.birds, PROFILES.high.mistBands], [5, 900, 2600, 70, 21, 4]);
  assert.deepEqual([PROFILES.medium.cloudOctaves, PROFILES.medium.snowNear, PROFILES.medium.snowFar, PROFILES.medium.windStreaks, PROFILES.medium.birds, PROFILES.medium.mistBands], [3, 450, 1200, 34, 12, 2]);
  assert.equal(PROFILES.medium.lodTable, 'medium');
  // real transmission on ULTRA only
  assert.deepEqual(TIERS.map((t) => PROFILES[t].transmission), [false, false, false, true]);
  assert.equal(PROFILES.medium.dprFloor, 1);
  assert.equal(PROFILES.high.surfaces, 'high');
  assert.equal(PROFILES.medium.surfaces, 'medium');
  assert.equal(PROFILES.medium.post, 'full');
  assert.equal(PROFILES.medium.aa, 'smaa');
});

test('LOW is the light tier', () => {
  const l = PROFILES.low;
  assert.equal(l.post, 'lite'); assert.equal(l.aa, 'fxaa'); assert.equal(l.msaa, 0); assert.equal(l.ao, false);
  assert.equal(l.shadowMap, 0); assert.equal(l.transmission, false); assert.equal(l.reflections, false);
  assert.equal(l.surfaces, 'low'); assert.equal(l.closeModels, false);
  assert.equal(l.textureCap, 512); assert.equal(l.textureCapHero, 1024);
  assert.ok(l.particles <= 300); assert.equal(l.dagRivals, 0); assert.ok(l.drawBudget <= 110);
  // 0.75 render scale on a DPR-1 screen
  const base = 1;
  assert.equal(Math.min(l.dprMax, Math.max(Math.min(l.dprFloor, base), base * l.dprScale)), 0.75);
});

function walk(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out); else if (/\.tsx?$/.test(f)) out.push(p);
  }
  return out;
}
test('render layers read the profile, not the store tier', () => {
  const root = fileURLToPath(new URL('../src/render/', import.meta.url));
  const allowed = new Set(['look/quality.ts', 'look/textureCap.ts', 'RacePrep.tsx']);
  const bad: string[] = [];
  for (const f of walk(root)) {
    const rel = f.slice(root.length);
    // the Auto / controller modules choose tiers, so they compare tier names by design
    if (allowed.has(rel) || rel.startsWith('quality/') || rel === 'look/governor.tsx') continue;
    const src = readFileSync(f, 'utf8');
    if (/\.quality\s*===|s\.quality\b|tier\s*===\s*'(high|medium)'/.test(src)) bad.push(rel);
  }
  assert.deepEqual(bad, []);
});
