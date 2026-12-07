/**
 * Seal Race audio preview: renders every sound, the music and a few demo
 * mixes to WAV with the exact recipes the game bakes (src/audio), and prints
 * peak / loudness per file.
 *
 *   node --experimental-strip-types scripts/audio-preview.ts <out-dir>
 *
 * Loudness is an approximation of ITU-R BS.1770 integrated loudness
 * (K-weighting + 400 ms blocks with the -70 LUFS absolute and -10 LU relative
 * gates), good enough to balance the mix.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Biquad, isStereo, mixInto, peak, stereo } from '../src/audio/dsp.ts';
import type { Rendered, Stereo } from '../src/audio/dsp.ts';
import { INSTRUMENT_IDS, SOUND_IDS, SOUNDS, bakeRateFor, renderSound, soundDef } from '../src/audio/sounds.ts';
import type { SoundDef } from '../src/audio/sounds.ts';
import { Composer, pickSample } from '../src/audio/music.ts';
import type { NoteEv, SongId } from '../src/audio/music.ts';
import { BAKE_RATE, BUS_LEVEL, FAMILY_GAIN, SONG_GAIN } from '../src/audio/mix.ts';

const OUT = process.argv[2] ?? './audio-preview';
const SR = 44100;
mkdirSync(join(OUT, 'sfx'), { recursive: true });
mkdirSync(join(OUT, 'music'), { recursive: true });
mkdirSync(join(OUT, 'mixes'), { recursive: true });

/* ---------------- WAV + meters ---------------- */

function wav(path: string, x: Rendered, sr: number): void {
  const L = isStereo(x) ? x.L : x, R = isStereo(x) ? x.R : x;
  const ch = isStereo(x) ? 2 : 1;
  const n = L.length;
  const buf = Buffer.alloc(44 + n * ch * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * ch * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(ch, 22);
  buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * ch * 2, 28); buf.writeUInt16LE(ch * 2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * ch * 2, 40);
  let o = 44;
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, L[i]!)) * 32767), o); o += 2;
    if (ch === 2) { buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, R[i]!)) * 32767), o); o += 2; }
  }
  writeFileSync(path, buf);
}

function lufs(x: Rendered, sr: number): number {
  const chans = isStereo(x) ? [x.L, x.R] : [x];
  const kw = chans.map((c) => {
    const a = new Biquad('peak', sr, 1681, 0.71, 4);
    const b = new Biquad('hp', sr, 38, 0.5);
    const y = new Float32Array(c.length);
    for (let i = 0; i < c.length; i++) y[i] = b.tick(a.tick(c[i]!));
    return y;
  });
  const blk = Math.floor(0.4 * sr), hop = Math.floor(0.1 * sr);
  const z: number[] = [];
  for (let s = 0; s + blk <= kw[0]!.length; s += hop) {
    let e = 0;
    for (const c of kw) for (let i = s; i < s + blk; i++) e += c[i]! * c[i]!;
    z.push(e / blk);
  }
  if (z.length === 0) { // short sounds: one block over the whole thing
    let e = 0; for (const c of kw) for (let i = 0; i < c.length; i++) e += c[i]! * c[i]!;
    z.push(e / Math.max(1, kw[0]!.length));
  }
  const L = (e: number) => -0.691 + 10 * Math.log10(e + 1e-12);
  const abs = z.filter((e) => L(e) > -70);
  if (abs.length === 0) return -99;
  const mean = abs.reduce((a, b) => a + b, 0) / abs.length;
  const rel = abs.filter((e) => L(e) > L(mean) - 10);
  return L(rel.reduce((a, b) => a + b, 0) / rel.length);
}

const db = (v: number) => (20 * Math.log10(v + 1e-12)).toFixed(1);
const report: string[] = [];
function save(rel: string, x: Rendered, note = ''): void {
  wav(join(OUT, rel), x, SR);
  const len = (isStereo(x) ? x.L : x).length / SR;
  const line = `${rel.padEnd(34)} ${len.toFixed(2).padStart(6)} s  peak ${db(peak(x)).padStart(6)} dBFS  ${lufs(x, SR).toFixed(1).padStart(6)} LUFS ${note}`;
  report.push(line);
  console.log(line);
}

/* ---------------- a tiny offline mixer (same gains as the engine) ---------------- */

const cache = new Map<string, Rendered[]>();
function variants(id: string): Rendered[] {
  let v = cache.get(id);
  if (!v) {
    const def = soundDef(id)!;
    v = [];
    // bake at the game's rate, then resample to the preview rate (as the browser does)
    for (let k = 0; k < def.variants; k++) { const sr = bakeRateFor(id, BAKE_RATE); v.push(resample(renderSound(id, k, sr), sr / SR)); }
    cache.set(id, v);
  }
  return v;
}

function resample(x: Rendered, step: number): Rendered {
  const one = (c: Float32Array) => {
    const n = Math.floor((c.length - 1) / step);
    const o = new Float32Array(Math.max(1, n));
    for (let i = 0; i < n; i++) { const p = i * step, j = Math.floor(p), f = p - j; o[i] = c[j]! * (1 - f) + c[j + 1]! * f; }
    return o;
  };
  return isStereo(x) ? { L: one(x.L), R: one(x.R) } : one(x);
}

let vi = 0;
/** Play a sound into `dst` at time t (s): gain = def gain * bus level * g. */
function play(dst: Stereo, id: string, t: number, g = 1, pan = 0, rate = 1): void {
  const def = soundDef(id)!;
  const vs = variants(id);
  const x = vs[vi++ % vs.length]!;
  const src = rate === 1 ? x : resample(x, rate);
  mixInto(dst, src, t * SR, def.gain * BUS_LEVEL[def.bus] * g, pan);
}

/** Loop a sound from t0 to t1 with a gain curve. */
function loop(dst: Stereo, id: string, t0: number, t1: number, gain: (t: number) => number, rate = 1): void {
  const def = soundDef(id)!;
  let x = variants(id)[0]!;
  if (rate !== 1) x = resample(x, rate);
  const L = isStereo(x) ? x.L : x, R = isStereo(x) ? x.R : x;
  const g0 = def.gain * BUS_LEVEL[def.bus];
  for (let i = Math.floor(t0 * SR), k = 0; i < Math.min(dst.L.length, t1 * SR); i++, k++) {
    const g = g0 * gain(i / SR);
    dst.L[i]! += L[k % L.length]! * g;
    dst.R[i]! += R[k % R.length]! * g;
  }
}

/** Sequence a song from t0 for dur seconds; `ctl(t)` sets intensity/lift; returns step count. */
function song(dst: Stereo, id: SongId, t0: number, dur: number, ctl?: (c: Composer, t: number) => void, gain: (t: number) => number = () => 1): void {
  const c = new Composer(id, 7);
  const evs: NoteEv[] = [];
  let t = t0, n = 0;
  while (t < t0 + dur && n < c.length()) {
    ctl?.(c, t - t0);
    const k = c.step(n, evs);
    for (let i = 0; i < k; i++) {
      const e = evs[i]!;
      const { id: sid, rate } = pickSample(e.fam, e.midi, n % 2);
      const vs = variants(sid);
      const x = vs[(n + i) % vs.length]!;
      const at = t + e.delay * c.stepSeconds();
      mixInto(dst, rate === 1 ? x : resample(x, rate), at * SR, e.vel * FAMILY_GAIN[e.fam] * SONG_GAIN[id] * BUS_LEVEL.music * gain(at), e.pan);
    }
    t += c.stepSeconds();
    n++;
  }
}

/** Master: the engine's glue + limiter, approximated (peak limiter with 5 ms lookahead). */
function master(x: Stereo, ceiling = 0.89): Stereo {
  const n = x.L.length, look = Math.floor(0.005 * SR);
  const rel = Math.exp(-1 / (0.15 * SR));
  let g = 1;
  const out = { L: new Float32Array(n), R: new Float32Array(n) };
  for (let i = 0; i < n; i++) {
    let p = 0;
    const j = Math.min(n - 1, i + look);
    p = Math.max(Math.abs(x.L[j]!), Math.abs(x.R[j]!));
    const want = p > ceiling ? ceiling / p : 1;
    g = want < g ? want : g * rel + want * (1 - rel);
    out.L[i] = x.L[i]! * g; out.R[i] = x.R[i]! * g;
  }
  return out;
}

/* ---------------- 1. every sound ---------------- */

const t0 = Date.now();
let bakedSamples = 0;
const bakeStart = performance.now();
for (const id of [...SOUND_IDS, ...INSTRUMENT_IDS]) {
  const def = soundDef(id)!;
  for (let k = 0; k < def.variants; k++) bakedSamples += (isStereo(renderSound(id, k, bakeRateFor(id, BAKE_RATE))) ? 2 : 1);
}
const bakeMs = performance.now() - bakeStart;

for (const id of SOUND_IDS) {
  const def = (SOUNDS as Record<string, SoundDef>)[id]!;
  const vs = variants(id);
  // all variants back to back (loops: 2 passes, to hear the seam)
  const gap = 0.25;
  const len = def.loop ? (isStereo(vs[0]!) ? (vs[0] as Stereo).L.length : (vs[0] as Float32Array).length) * 2 / SR + 0.1
    : vs.reduce((a, x) => a + (isStereo(x) ? x.L.length : x.length) / SR + gap, 0.1);
  const out = stereo(len, SR);
  if (def.loop) {
    const x = vs[0]!;
    const n = (isStereo(x) ? x.L : x).length;
    mixInto(out, x, 0, def.gain * BUS_LEVEL[def.bus]); mixInto(out, x, n, def.gain * BUS_LEVEL[def.bus]);
  } else {
    let t = 0.05;
    for (const x of vs) { mixInto(out, x, t * SR, def.gain * BUS_LEVEL[def.bus]); t += (isStereo(x) ? x.L.length : x.length) / SR + gap; }
  }
  save(`sfx/${id}.wav`, out, def.loop ? '(loop x2)' : `(${vs.length} variant${vs.length > 1 ? 's' : ''})`);
}

/* ---------------- 2. music ---------------- */

{
  const out = stereo(42, SR);
  song(out, 'lobby', 0, 41);
  save('music/lobby-theme.wav', master(out));
}
{
  const out = stereo(78, SR);
  // countdown-free race: intensity 1, then 2 from 30 s, the final-sprint lift for the last 15 s
  song(out, 'race', 0, 77, (c, t) => { c.intensity = t < 30 ? 1 : 2; c.lift = t > 62; });
  save('music/race-theme.wav', master(out), '(intensity 1 -> 2 at 30 s, lift at 62 s)');
}
{
  const out = stereo(5, SR);
  song(out, 'podium', 0, 5);
  save('music/podium-jingle.wav', master(out));
}

/* ---------------- 3. demo mixes ---------------- */

{ // Glacier Run bed: light wind, birds, crowd near the start fading out
  const out = stereo(24, SR);
  loop(out, 'wind-light', 0, 24, () => 1);
  loop(out, 'crowd', 0, 24, (t) => Math.max(0, 1 - t / 10));
  for (let t = 1.5; t < 24; t += 2.5 + (t * 7 % 3)) play(out, 'bird', t, 0.8, Math.sin(t) * 0.7);
  save('mixes/ambience-glacier.wav', master(out));
}
{ // Ice Canyon bed: deep wind, creaks, drips, the lake hum, then the waterfall swelling up
  const out = stereo(28, SR);
  loop(out, 'wind-deep', 0, 28, () => 1);
  loop(out, 'lake', 6, 16, (t) => Math.min(1, (t - 6) / 2, (16 - t) / 2));
  loop(out, 'waterfall', 14, 28, (t) => Math.min(1, (t - 14) / 8));
  for (let t = 2; t < 26; t += 4.3) play(out, 'creak', t, 1, Math.cos(t) * 0.7);
  for (let t = 0.7; t < 14; t += 1.3 + (t * 3 % 1.1)) play(out, 'drip', t, 1, Math.sin(t * 3) * 0.8);
  save('mixes/ambience-canyon.wav', master(out));
}
{ // a race moment: slide hiss rising, lane swishes, a boost with the DAG ticks, fish, a bump, music under it
  const out = stereo(16, SR);
  const speed = (t: number) => Math.min(1, t / 3);
  song(out, 'race', 0, 16, (c) => { c.intensity = 1; }, (t) => (t > 4 && t < 4.6 ? 0.7 : 1));
  loop(out, 'slide', 0, 16, (t) => 0.3 + 0.7 * speed(t), 1);
  loop(out, 'wind-light', 0, 16, () => 0.6);
  play(out, 'beep', 0.0); play(out, 'beep', 1.0); play(out, 'beep', 2.0); play(out, 'go', 3.0);
  play(out, 'swish', 3.6, 1, -0.5); play(out, 'swish', 5.4, 1, 0.5);
  play(out, 'boost-start', 4.0);
  loop(out, 'boost-loop', 4.0, 7.0, (t) => Math.min(1, (t - 4) / 0.3, (7 - t) / 0.3));
  const c = new Composer('race', 7);
  for (let i = 0; i < 30; i++) {
    const t = 4.1 + i * 0.1;
    const m = c.dagPitch(Math.floor(t / c.stepSeconds()), i, false);
    const def = soundDef('dag')!;
    const x = resample(variants('dag')[0]!, Math.pow(2, (m - (def.root ?? 84)) / 12));
    mixInto(out, x, t * SR, def.gain * BUS_LEVEL.sfx * (0.8 + (i % 3) * 0.1), ((i * 0.37) % 1) - 0.5);
  }
  play(out, 'boost-end', 7.0);
  play(out, 'fish', 8.0); play(out, 'fish', 8.4); play(out, 'teal-fish', 9.2);
  play(out, 'thud', 10.5, 1, 0.4); play(out, 'squeak', 10.52, 1, 0.5);
  play(out, 'link', 12); loop(out, 'rope', 12.1, 14, () => 1, 1.1); play(out, 'sling', 14);
  play(out, 'ice-shatter', 15, 0.6, -0.6);
  save('mixes/race-moment.wav', master(out));
}
{ // the finish: crowd swell as you come in, fanfare + cheer, music ducked
  const out = stereo(9, SR);
  song(out, 'race', 0, 9, (c) => { c.intensity = 2; c.lift = true; }, (t) => (t > 4 ? 0.35 : 1));
  loop(out, 'slide', 0, 4.2, () => 0.8);
  loop(out, 'crowd', 0, 9, (t) => Math.min(1.4, 0.2 + t * 0.3));
  play(out, 'fanfare', 4, 1, 0, 1);
  play(out, 'cheer', 4.05);
  save('mixes/finish-win.wav', master(out));
}
{ // underwater: splash, then the world muffled with bubbles, surface
  const out = stereo(6, SR);
  play(out, 'splash', 0.2);
  loop(out, 'bubbles', 0.4, 4.2, (t) => Math.min(1, (t - 0.4) / 0.3, (4.2 - t) / 0.3));
  play(out, 'surface', 4.2);
  save('mixes/dive.wav', master(out));
}
{ // interaction pack
  const out = stereo(8, SR);
  const seq: readonly (readonly [string, number])[] = [['pickup', 0.2], ['throw', 1], ['snow-hit', 1.6], ['snow-puff', 2.4], ['knock-pop', 3.2], ['revenge', 4.2], ['streak', 5.4], ['thanks', 6.6]];
  for (const [id, t] of seq) play(out, id, t);
  save('mixes/interaction-pack.wav', master(out));
}

writeFileSync(join(OUT, 'levels.txt'), report.join('\n') + '\n');
console.log(`\nbake: ${[...SOUND_IDS, ...INSTRUMENT_IDS].length} sounds, all variants at ${BAKE_RATE} Hz in ${bakeMs.toFixed(0)} ms (${bakedSamples} buffers)`);
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)} s -> ${OUT}`);
