/**
 * A tiny offline synthesis kit: everything Seal Race hears is rendered from
 * these functions into plain Float32Arrays, once, at a low sample rate.
 *
 * Pure TypeScript, no DOM and no Web Audio: the browser bakes the arrays in a
 * worker (audio/bakeWorker.ts) and wraps them in AudioBuffers; the preview
 * script (scripts/audio-preview.ts) runs the same code in Node and writes
 * WAV files. So the preview is exactly what plays in the game.
 *
 * Building blocks: seeded noise (white / pink / brown), RBJ biquads with
 * per-block coefficient updates, envelopes, additive and FM partials, a
 * Schroeder-Moorer room for baked tails, seamless loop crossfades.
 */

export type Mono = Float32Array;
export interface Stereo { L: Float32Array; R: Float32Array }
export type Rendered = Mono | Stereo;

export function isStereo(x: Rendered): x is Stereo {
  return (x as Stereo).L !== undefined;
}

/* ---------------- random ---------------- */

/** mulberry32: small, fast, seeded. Returns floats in [0, 1). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/* ---------------- buffers ---------------- */

export function mono(sec: number, sr: number): Mono {
  return new Float32Array(Math.max(1, Math.ceil(sec * sr)));
}

export function stereo(sec: number, sr: number): Stereo {
  return { L: mono(sec, sr), R: mono(sec, sr) };
}

/** Mix `src` into `dst` at sample offset `at` with gain and an equal-power pan (-1..1) when dst is stereo. */
export function mixInto(dst: Rendered, src: Rendered, at: number, gain = 1, pan = 0): void {
  const o = Math.max(0, Math.round(at));
  if (isStereo(dst)) {
    const a = (Math.max(-1, Math.min(1, pan)) + 1) * Math.PI / 4;
    const gl = Math.cos(a) * gain * Math.SQRT2, gr = Math.sin(a) * gain * Math.SQRT2;
    const sL = isStereo(src) ? src.L : src, sR = isStereo(src) ? src.R : src;
    const n = Math.min(sL.length, dst.L.length - o);
    for (let i = 0; i < n; i++) { dst.L[o + i]! += sL[i]! * gl; dst.R[o + i]! += sR[i]! * gr; }
  } else {
    const s = isStereo(src) ? src.L : src;
    const n = Math.min(s.length, dst.length - o);
    for (let i = 0; i < n; i++) dst[o + i]! += s[i]! * gain;
  }
}

export function peak(x: Rendered): number {
  let p = 0;
  const chans = isStereo(x) ? [x.L, x.R] : [x];
  for (const c of chans) for (let i = 0; i < c.length; i++) { const v = Math.abs(c[i]!); if (v > p) p = v; }
  return p;
}

/** Scale so the peak is `to` (linear). */
export function normalize<T extends Rendered>(x: T, to: number): T {
  const p = peak(x);
  if (p < 1e-9) return x;
  const g = to / p;
  for (const c of isStereo(x) ? [x.L, x.R] : [x as Mono]) for (let i = 0; i < c.length; i++) c[i]! *= g;
  return x;
}

/** Short linear fades at both ends (no clicks). */
export function fadeEnds(x: Rendered, sr: number, inMs = 2, outMs = 12): void {
  const fi = Math.floor(inMs / 1000 * sr), fo = Math.floor(outMs / 1000 * sr);
  for (const c of isStereo(x) ? [x.L, x.R] : [x as Mono]) {
    const n = c.length;
    for (let i = 0; i < fi && i < n; i++) c[i]! *= i / fi;
    for (let i = 0; i < fo && i < n; i++) c[n - 1 - i]! *= i / fo;
  }
}

/** Drop trailing near-silence (keeps buffers small). */
export function trim<T extends Rendered>(x: T, sr: number, floor = 0.0006): T {
  const chans = isStereo(x) ? [x.L, x.R] : [x as Mono];
  let end = 0;
  for (const c of chans) for (let i = c.length - 1; i > end; i--) if (Math.abs(c[i]!) > floor) { end = i; break; }
  end = Math.min(chans[0]!.length, end + Math.floor(sr * 0.01));
  if (isStereo(x)) return { L: x.L.slice(0, end), R: x.R.slice(0, end) } as T;
  const out = (x as Mono).slice(0, end) as T;
  fadeEnds(out, sr, 0, 8);
  return out;
}

/**
 * Seamless loop: renders are made `xf` seconds longer than the loop; the
 * extra tail is crossfaded (equal power) over the head, then cut.
 */
export function makeLoop<T extends Rendered>(x: T, sr: number, xf: number): T {
  const n = Math.floor(xf * sr);
  const fix = (c: Float32Array): Float32Array => {
    const len = c.length - n;
    const out = c.slice(0, len);
    for (let i = 0; i < n; i++) {
      const k = i / n;
      out[i] = c[len + i]! * Math.cos(k * Math.PI / 2) + c[i]! * Math.sin(k * Math.PI / 2);
    }
    return out;
  };
  if (isStereo(x)) return { L: fix(x.L), R: fix(x.R) } as T;
  return fix(x as Mono) as T;
}

/* ---------------- noise ---------------- */

export function white(n: number, r: () => number): Mono {
  const d = new Float32Array(n);
  for (let i = 0; i < n; i++) d[i] = r() * 2 - 1;
  return d;
}

/** Pink noise (Paul Kellet's refined filter), roughly unit peak. */
export function pink(n: number, r: () => number): Mono {
  const d = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n; i++) {
    const w = r() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852; b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
    d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
  return d;
}

/** Brown (integrated, leaky) noise: deep rumble for wind and water. */
export function brown(n: number, r: () => number, leak = 0.985): Mono {
  const d = new Float32Array(n);
  let b = 0;
  for (let i = 0; i < n; i++) { b = b * leak + (r() * 2 - 1) * 0.06; d[i] = b * 3; }
  return d;
}

/* ---------------- filters ---------------- */

export type FilterType = 'lp' | 'hp' | 'bp' | 'peak' | 'notch';

/** RBJ cookbook biquad, transposed direct form II. */
export class Biquad {
  private b0 = 1; private b1 = 0; private b2 = 0; private a1 = 0; private a2 = 0;
  private z1 = 0; private z2 = 0;
  readonly type: FilterType;
  private readonly sr: number;
  constructor(type: FilterType, sr: number, f = 1000, q = 0.707, gainDb = 0) { this.type = type; this.sr = sr; this.set(f, q, gainDb); }
  set(f: number, q = 0.707, gainDb = 0): void {
    const w = 2 * Math.PI * Math.max(10, Math.min(f, this.sr * 0.47)) / this.sr;
    const cw = Math.cos(w), sw = Math.sin(w), alpha = sw / (2 * Math.max(0.05, q));
    let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
    switch (this.type) {
      case 'lp': b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = b0; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'hp': b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = b0; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'bp': b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'notch': b0 = 1; b1 = -2 * cw; b2 = 1; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; break;
      case 'peak': {
        const A = Math.pow(10, gainDb / 40);
        b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A;
        break;
      }
    }
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = a1 / a0; this.a2 = a2 / a0;
  }
  tick(x: number): number {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

/**
 * Filter a buffer in place; `f(t)` (seconds) gives the cutoff, re-evaluated
 * every 32 samples (sweeps without zipper noise).
 */
export function filter(x: Mono, sr: number, type: FilterType, f: number | ((t: number) => number), q = 0.707, gainDb = 0): Mono {
  const bq = new Biquad(type, sr, typeof f === 'number' ? f : f(0), q, gainDb);
  for (let i = 0; i < x.length; i++) {
    if (typeof f !== 'number' && (i & 31) === 0) bq.set(f(i / sr), q, gainDb);
    x[i] = bq.tick(x[i]!);
  }
  return x;
}

/** One-pole low-pass in place (cheap smoothing). */
export function onePole(x: Mono, sr: number, f: number): Mono {
  const a = Math.exp(-2 * Math.PI * f / sr);
  let y = 0;
  for (let i = 0; i < x.length; i++) { y = x[i]! * (1 - a) + y * a; x[i] = y; }
  return x;
}

/* ---------------- envelopes ---------------- */

/** Attack (linear) then exponential decay to -60 dB over `decay` s. */
export function envAD(t: number, attack: number, decay: number): number {
  if (t < 0) return 0;
  if (t < attack) return t / attack;
  return Math.exp(-6.9 * (t - attack) / Math.max(1e-4, decay));
}

/** Attack, hold, release; smooth (raised cosine) edges. */
export function envAHR(t: number, a: number, h: number, r: number): number {
  if (t < 0) return 0;
  if (t < a) return 0.5 - 0.5 * Math.cos(Math.PI * t / a);
  if (t < a + h) return 1;
  const k = (t - a - h) / r;
  return k >= 1 ? 0 : 0.5 + 0.5 * Math.cos(Math.PI * k);
}

export function applyEnv(x: Mono, sr: number, e: (t: number) => number): Mono {
  for (let i = 0; i < x.length; i++) x[i]! *= e(i / sr);
  return x;
}

/* ---------------- oscillators ---------------- */

export type Wave = 'sine' | 'tri' | 'saw' | 'square' | 'pulse25';

function waveAt(w: Wave, ph: number): number {
  const p = ph - Math.floor(ph);
  switch (w) {
    case 'sine': return Math.sin(2 * Math.PI * p);
    case 'tri': return p < 0.5 ? 4 * p - 1 : 3 - 4 * p;
    case 'saw': return 2 * p - 1;
    case 'square': return p < 0.5 ? 1 : -1;
    case 'pulse25': return p < 0.25 ? 1 : -1;
  }
}

/**
 * Add an oscillator into `x`: `freq(t)` in Hz, `amp(t)` linear. Saw/square
 * get a gentle one-pole to tame aliasing (we bake at low sample rates).
 */
export function osc(x: Mono, sr: number, w: Wave, freq: number | ((t: number) => number), amp: number | ((t: number) => number), start = 0, phase0 = 0): Mono {
  let ph = phase0;
  const i0 = Math.max(0, Math.floor(start * sr));
  let lp = 0;
  const smooth = w === 'saw' || w === 'square' || w === 'pulse25';
  for (let i = i0; i < x.length; i++) {
    const t = (i - i0) / sr;
    const f = typeof freq === 'number' ? freq : freq(t);
    const a = typeof amp === 'number' ? amp : amp(t);
    let v = waveAt(w, ph);
    if (smooth) { lp += (v - lp) * (1 - Math.exp(-2 * Math.PI * Math.min(sr * 0.3, f * 14) / sr)); v = lp; }
    x[i]! += v * a;
    ph += f / sr;
  }
  return x;
}

/**
 * A struck bar / bell: inharmonic partials, each with its own decay.
 * `partials`: [ratio, gain, decay seconds].
 */
export function struck(x: Mono, sr: number, f0: number, partials: readonly (readonly [number, number, number])[], start = 0, gain = 1, attack = 0.002): Mono {
  const i0 = Math.floor(start * sr);
  for (const [ratio, g, dec] of partials) {
    const f = f0 * ratio;
    if (f > sr * 0.45) continue;
    const w = 2 * Math.PI * f / sr;
    const k = Math.exp(-6.9 / (dec * sr));
    let env = 1;
    const end = Math.min(x.length, i0 + Math.ceil(dec * sr * 1.05));
    for (let i = i0; i < end; i++) {
      const n = i - i0;
      const a = n < attack * sr ? n / (attack * sr) : 1;
      x[i]! += Math.sin(w * n) * env * a * g * gain;
      env *= k;
    }
  }
  return x;
}

/** Simple 2-operator FM tone: carrier f, modulator f*ratio, index decaying. */
export function fm(x: Mono, sr: number, f: number, ratio: number, index: (t: number) => number, amp: (t: number) => number, start = 0): Mono {
  const i0 = Math.floor(start * sr);
  let pc = 0, pm = 0;
  for (let i = i0; i < x.length; i++) {
    const t = (i - i0) / sr;
    const m = Math.sin(2 * Math.PI * pm) * index(t);
    x[i]! += Math.sin(2 * Math.PI * pc + m) * amp(t);
    pc += f / sr; pm += f * ratio / sr;
  }
  return x;
}

/* ---------------- room ---------------- */

/**
 * Schroeder-Moorer reverb (4 damped combs + 2 allpasses per ear, ears
 * decorrelated by delay spread). Used to bake small rooms into tails and to
 * give the preview mixes a little space. Returns a new stereo buffer, wet only.
 */
export function room(x: Rendered, sr: number, size = 0.7, damp = 0.35, tail = 1.2): Stereo {
  const inL = isStereo(x) ? x.L : x, inR = isStereo(x) ? x.R : x;
  const n = inL.length + Math.floor(tail * sr);
  const out = { L: new Float32Array(n), R: new Float32Array(n) };
  const scale = sr / 44100;
  const combs = [1116, 1188, 1277, 1356];
  const aps = [556, 441];
  const ear = (src: Float32Array, dst: Float32Array, spread: number) => {
    const cbufs = combs.map((d) => new Float32Array(Math.floor((d + spread) * scale * (0.6 + size * 0.6))));
    const cidx = combs.map(() => 0);
    const cfilt = combs.map(() => 0);
    const abufs = aps.map((d) => new Float32Array(Math.floor((d + spread) * scale)));
    const aidx = aps.map(() => 0);
    const fb = 0.7 + size * 0.26;
    for (let i = 0; i < n; i++) {
      const xin = (i < src.length ? src[i]! : 0) * 0.15;
      let acc = 0;
      for (let c = 0; c < cbufs.length; c++) {
        const b = cbufs[c]!; const j = cidx[c]!;
        const y = b[j]!;
        cfilt[c] = y * (1 - damp) + cfilt[c]! * damp;
        b[j] = xin + cfilt[c]! * fb;
        cidx[c] = (j + 1) % b.length;
        acc += y;
      }
      for (let a = 0; a < abufs.length; a++) {
        const b = abufs[a]!; const j = aidx[a]!;
        const bv = b[j]!;
        const y = -acc + bv;
        b[j] = acc + bv * 0.5;
        aidx[a] = (j + 1) % b.length;
        acc = y;
      }
      dst[i] = acc;
    }
  };
  ear(inL, out.L, 0);
  ear(inR, out.R, 23);
  return out;
}

/** dry + wet room, stereo. */
export function withRoom(x: Rendered, sr: number, wet: number, size = 0.6, damp = 0.4, tail = 1): Stereo {
  const w = room(x, sr, size, damp, tail);
  const dry = isStereo(x) ? x : { L: x, R: x };
  const out = { L: new Float32Array(w.L.length), R: new Float32Array(w.R.length) };
  for (let i = 0; i < out.L.length; i++) {
    out.L[i] = (i < dry.L.length ? dry.L[i]! : 0) + w.L[i]! * wet;
    out.R[i] = (i < dry.R.length ? dry.R[i]! : 0) + w.R[i]! * wet;
  }
  return out;
}

/** Soft saturation (tanh), drive > 1 = warmer. */
export function saturate(x: Mono, drive: number): Mono {
  const k = 1 / Math.tanh(drive);
  for (let i = 0; i < x.length; i++) x[i] = Math.tanh(x[i]! * drive) * k;
  return x;
}

export const midiHz = (m: number): number => 440 * Math.pow(2, (m - 69) / 12);
