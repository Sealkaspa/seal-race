/**
 * Black blocks on screen (online and offline): one NaN pixel in the HDR scene buffer is carried by the bloom's
 * mip chain into large blocks. The source found was the boost aura's fresnel, pow(1 - |dot|, 2.6) of a base a
 * hair under 0 where the shell faces the camera; the same pattern blacked out the bloom once before (jellyfish).
 * These tests pin the source fix, the shader pattern across the game, and the post chain's guard.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FINITE_CAP, FINITE_FRAG, FinitePass } from '../src/render/look/finitePass.ts';
import { AURA_FRESNEL } from '../src/render/seal/aura.ts';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function sources(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.tsx?$/.test(f)) out.push(p);
  }
  return out;
}

/** GLSL pow() in float32: a negative base is NaN, as on the GPU. */
const f32 = Math.fround;
const glslPow = (x: number, y: number): number => (x < 0 ? Number.NaN : f32(Math.pow(f32(x), y)));
function normalize3(v: number[]): number[] {
  const l = f32(Math.sqrt(f32(f32(v[0]! * v[0]!) + f32(v[1]! * v[1]!) + f32(v[2]! * v[2]!))));
  return v.map((x) => f32(x / l));
}
const dot3 = (a: number[], b: number[]): number => f32(f32(f32(a[0]! * b[0]!) + f32(a[1]! * b[1]!)) + f32(a[2]! * b[2]!));

test('float32: |dot| of two normalised, nearly parallel vectors can exceed 1 (why the base must be clamped)', () => {
  // search a small neighbourhood of a head-on view for a pair whose float32 dot rounds over 1
  let over = 0;
  for (let i = 1; i < 2000 && !over; i++) {
    const n = normalize3([1e-4 * i, 1, 3e-5 * i]);
    const v = normalize3([1e-4 * i + 1e-7, 1, 3e-5 * i - 1e-7]);
    const d = Math.abs(dot3(n, v));
    if (d > 1) over = d;
  }
  assert.ok(over > 1, 'expected a float32 dot over 1');
  assert.ok(Number.isNaN(glslPow(1 - over, 2.6)), 'unclamped: NaN');
  assert.ok(Number.isFinite(glslPow(Math.min(1, Math.max(0, 1 - over)), 2.6)), 'clamped: finite');
});

test('the boost aura clamps its fresnel base before pow()', () => {
  assert.match(AURA_FRESNEL, /pow\(\s*clamp\(\s*1\.0\s*-\s*abs\(\s*dot\(/);
  const seals = readFileSync(join(SRC, 'render/Seals.tsx'), 'utf8');
  assert.ok(seals.includes("from './seal/aura'") || seals.includes("from './seal/aura.ts'"), 'Seals.tsx uses the shared aura material');
});

test('no shader takes pow() of 1.0 minus a raw dot product (it goes negative by rounding)', () => {
  const bad: string[] = [];
  for (const f of sources(SRC)) {
    const s = readFileSync(f, 'utf8');
    const re = /pow\(\s*1\.0\s*-\s*(abs\(\s*)?dot\(/g;
    for (let m = re.exec(s); m; m = re.exec(s)) bad.push(`${f.slice(SRC.length + 1)}:${s.slice(0, m.index).split('\n').length}`);
  }
  assert.deepEqual(bad, [], 'clamp the base: pow(clamp(1.0 - abs(dot(a, b)), 0.0, 1.0), k)');
});

test('the guard tests the float bits (fast-math compilers may fold isnan/isinf) and replaces per component', () => {
  const code = FINITE_FRAG.replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /isnan|isinf/);
  assert.match(code, /floatBitsToUint\(c\)\s*&\s*0x7f800000u/);
  // mix(NaN, 0.0, 1.0) is still NaN: the replacement must be a select
  assert.doesNotMatch(code, /mix\(/);
  assert.ok(FINITE_CAP < 65504, 'cap under half float max');
  // the bit rule, on float32 values: exponent all ones = NaN or ±Infinity, nothing else
  const bits = (x: number) => { const dv = new DataView(new ArrayBuffer(4)); dv.setFloat32(0, x); return dv.getUint32(0); };
  const nonFinite = (x: number) => (bits(x) & 0x7f800000) === 0x7f800000;
  for (const x of [Number.NaN, Infinity, -Infinity, 1e39]) assert.equal(nonFinite(x), true, String(x));
  for (const x of [0, -0, 1, -1, 65504, 3.4e38, 1e-40]) assert.equal(nonFinite(x), false, String(x));
});

test('the guard is a full-screen pass that swaps (bloom then reads its clean output)', () => {
  const p = new FinitePass();
  assert.equal(p.name, 'FinitePass');
  assert.equal(p.needsSwap, true);
  const postfx = readFileSync(join(SRC, 'render/look/PostFX.tsx'), 'utf8');
  const iFinite = postfx.indexOf('c.addPass(finite)');
  const iEffects = postfx.indexOf('c.addPass(new EffectPass(camera, ...effects))');
  assert.ok(iFinite > 0 && iEffects > iFinite, 'the guard runs before the bloom / grade pass');
});
