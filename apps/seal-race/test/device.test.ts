/** Auto quality, step 1: GPU families from real renderer strings, and the prior's caps. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateRefresh, gpuFamily, isSoftwareRenderer, localHash, prior, screenClass, snapRefresh } from '../src/render/quality/device.ts';
import type { GpuClass } from '../src/render/quality/device.ts';

const CASES: [string, GpuClass][] = [
  // Chrome / Edge on Windows (ANGLE D3D11)
  ['ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'intel-old'],
  ['ANGLE (Intel, Intel(R) HD Graphics 520 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'intel-old'],
  ['ANGLE (Intel, Intel(R) Iris(R) Plus Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'intel-old'],
  ['ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'intel-xe'],
  ['ANGLE (Intel, Intel(R) Arc(TM) A770 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'intel-xe'],
  ['ANGLE (Intel, Intel(R) Arc(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'intel-xe'],
  ['ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'nvidia'],
  ['ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'nvidia'],
  ['ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'nvidia'],
  ['ANGLE (NVIDIA, NVIDIA GeForce GTX 1060 6GB Direct3D11 vs_5_0 ps_5_0, D3D11)', 'nvidia'],
  ['ANGLE (NVIDIA, NVIDIA GeForce MX250 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'nvidia'],
  ['ANGLE (NVIDIA, NVIDIA GeForce GT 1030 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'nvidia'],
  ['ANGLE (NVIDIA, NVIDIA GeForce RTX 3050 Laptop GPU Direct3D11 vs_5_0 ps_5_0, D3D11)', 'nvidia'],
  ['ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)', 'amd-dgpu'],
  ['ANGLE (AMD, AMD Radeon RX 580 2048SP Direct3D11 vs_5_0 ps_5_0, D3D11)', 'amd-dgpu'],
  ['ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'amd-igpu'],
  ['ANGLE (AMD, AMD Radeon(TM) Vega 8 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'amd-igpu'],
  ['ANGLE (AMD, AMD Radeon 780M Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'amd-igpu'],
  ['ANGLE (AMD, AMD Radeon(TM) R7 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)', 'amd-igpu'],
  ['ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)', 'software'],
  // Chrome on macOS (ANGLE Metal)
  ['ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Pro, Unspecified Version)', 'apple-m'],
  ['ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)', 'apple-m'],
  ['ANGLE (Intel Inc., Intel(R) UHD Graphics 630, OpenGL 4.1)', 'intel-old'],
  ['ANGLE (AMD, AMD Radeon Pro 5500M OpenGL Engine, OpenGL 4.1)', 'amd-dgpu'],
  // Safari
  ['Apple GPU', 'apple-gpu'],
  // Firefox (sanitised)
  ['Intel(R) HD Graphics 400', 'intel-old'],
  ['ANGLE (NVIDIA, NVIDIA GeForce GTX 980 Direct3D11 vs_5_0 ps_5_0), or similar', 'nvidia'],
  ['Radeon R9 200 Series, or similar', 'amd-dgpu'],
  ['Mozilla', 'unknown'],
  // Linux
  ['Mesa Intel(R) UHD Graphics 620 (KBL GT2)', 'intel-old'],
  ['Mesa Intel(R) Xe Graphics (TGL GT2)', 'intel-xe'],
  ['AMD Radeon RX 7900 XTX (radeonsi, navi31, LLVM 16.0.6, DRM 3.54, 6.5.0)', 'amd-dgpu'],
  ['NVIDIA GeForce RTX 2060/PCIe/SSE2', 'nvidia'],
  ['llvmpipe (LLVM 15.0.7, 256 bits)', 'software'],
  ['softpipe', 'software'],
  ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)', 'software'],
  ['Google SwiftShader', 'software'],
  // phones and tablets
  ['Mali-G78', 'mobile'],
  ['Adreno (TM) 650', 'mobile'],
  ['PowerVR Rogue GE8320', 'mobile'],
  ['', 'unknown'],
  ['Some Future GPU 9000', 'unknown'],
];

test('gpuFamily: about 40 real renderer strings', () => {
  for (const [r, fam] of CASES) assert.equal(gpuFamily(r), fam, r);
});

test('software renderers go straight to LOW (+ the 30 fps cap, no probe)', () => {
  for (const r of ['Google SwiftShader', 'llvmpipe (LLVM 15.0.7, 256 bits)', 'ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0, D3D11)']) {
    assert.ok(isSoftwareRenderer(r));
    const p = prior({ renderer: r });
    assert.equal(p.tier, 'low');
    assert.equal(p.software, true);
  }
});

test('prior: no weak or unknown machine starts on High', () => {
  for (const [r, fam] of CASES) {
    const p = prior({ renderer: r });
    if (p.tier === 'high') assert.ok(fam === 'nvidia' || fam === 'amd-dgpu', `${r} -> high`);
  }
  assert.equal(prior({ renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)' }).tier, 'low');
  assert.equal(prior({ renderer: 'Apple GPU' }).tier, 'medium');
  assert.equal(prior({ renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Pro, Unspecified Version)' }).tier, 'medium');
  assert.equal(prior({ renderer: 'Mozilla' }).tier, 'medium');
  assert.equal(prior({ renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)' }).tier, 'high');
  assert.equal(prior({ renderer: 'ANGLE (NVIDIA, NVIDIA GeForce MX250 Direct3D11 vs_5_0 ps_5_0, D3D11)' }).tier, 'medium');
  assert.equal(prior({ renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3050 Laptop GPU Direct3D11 vs_5_0 ps_5_0, D3D11)' }).tier, 'medium');
});

test('prior: memory and cores only ever cap', () => {
  const rtx = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3070 Direct3D11 vs_5_0 ps_5_0, D3D11)';
  assert.equal(prior({ renderer: rtx, deviceMemory: 8, cores: 16 }).tier, 'high');
  assert.equal(prior({ renderer: rtx, deviceMemory: 4 }).tier, 'medium');
  assert.equal(prior({ renderer: rtx, deviceMemory: 2 }).tier, 'low');
  assert.equal(prior({ renderer: rtx, cores: 4 }).tier, 'medium');
  assert.equal(prior({ renderer: 'Mali-G78', deviceMemory: 8, cores: 8 }).tier, 'low', 'never raised');
});

test('refresh estimate: the vsync period from rAF intervals, even with missed frames', () => {
  const at = (hz: number, n: number, missEvery = 0) => Array.from({ length: n }, (_, i) => (missEvery && i % missEvery === 0 ? 2000 / hz : 1000 / hz) + (Math.sin(i) * 0.3));
  assert.equal(estimateRefresh(at(60, 90)), 60);
  assert.equal(estimateRefresh(at(120, 90)), 120);
  assert.equal(estimateRefresh(at(144, 90)), 144);
  assert.equal(estimateRefresh(at(30, 90)), 30);
  assert.equal(estimateRefresh(at(60, 90, 3)), 60, 'a third of the frames missed: still 60 Hz');
  assert.equal(estimateRefresh(at(60, 10)), null, 'too few samples');
  // a slow GPU on a 60 Hz display: most frames miss, a few light ones still show the 60 Hz period
  assert.equal(estimateRefresh(Array.from({ length: 180 }, (_, i) => (i % 6 === 0 ? 16.7 : i % 2 ? 33.3 : 50))), 60);
  assert.equal(snapRefresh(59.94), 60);
  assert.equal(snapRefresh(74), 75);
});

/** Deterministic noise in [-1, 1). */
const noise = (i: number) => ((Math.sin(i * 12.9898) * 43758.5453) % 1);

test('refresh estimate: a loaded 60 Hz display stays 60 (late frames give short catch-up intervals)', () => {
  // a busy lobby: a third of the frames start late by 2.5-4.5 ms, so the next interval is that much
  // shorter (this read 75 Hz from the 10th percentile); a few missed vsyncs; 0.3 ms timer jitter
  const v: number[] = [];
  for (let i = 0; i < 180; i++) {
    const late = i % 3 === 1 ? 2.5 + (noise(i) + 1) : 0;
    const base = i % 9 === 0 ? 2000 / 60 : 1000 / 60;
    v.push(base + late + 0.3 * noise(i + 99));
    if (late) v.push(1000 / 60 - late + 0.3 * noise(i + 7));
  }
  assert.equal(estimateRefresh(v), 60);
  // the same on a 120 Hz display
  assert.equal(estimateRefresh(v.map((x) => x / 2)), 120);
});

test('refresh estimate: vsync off (intervals follow the GPU, not a grid) gives no estimate', () => {
  // uncapped: 4-11 ms, as the frame's cost varies (this read 120, 165 or 240 Hz)
  const v = Array.from({ length: 180 }, (_, i) => 7.5 + 3.5 * noise(i));
  assert.equal(estimateRefresh(v), null);
  const busier = Array.from({ length: 180 }, (_, i) => 9 + 2 * noise(i * 3 + 1));
  assert.equal(estimateRefresh(busier), null);
});

test('refresh estimate: a window with a long task is not used', () => {
  const v = Array.from({ length: 180 }, (_, i) => (i === 50 ? 140 : 1000 / 60 + 0.2 * noise(i)));
  assert.equal(estimateRefresh(v), null);
  v[50] = 1000 / 60;
  assert.equal(estimateRefresh(v), 60);
});

test('refresh estimate: every common rate, clean, is itself (never a multiple or a divisor)', () => {
  for (const hz of [30, 50, 60, 75, 90, 100, 120, 144, 165, 240]) {
    const v = Array.from({ length: 120 }, (_, i) => 1000 / hz + 0.15 * noise(i));
    assert.equal(estimateRefresh(v), hz, `${hz} Hz`);
  }
});

test('local fingerprints: stable, never the string itself', () => {
  assert.equal(localHash('Apple GPU'), localHash('Apple GPU'));
  assert.notEqual(localHash('Apple GPU'), localHash('Apple GPU '));
  assert.match(localHash('ANGLE (Intel)'), /^[0-9a-f]{8}$/);
  assert.equal(screenClass(1440, 900, 2), '1440x960@2');
});
