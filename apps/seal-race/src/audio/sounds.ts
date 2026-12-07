/**
 * Every Seal Race sound as a recipe: (sample rate, seeded random, variant)
 * -> samples. Pure data + DSP (dsp.ts), no Web Audio, so the same recipes
 * bake in the browser (a worker) and in the Node preview script.
 *
 * Design notes:
 * - Feedback sounds are short, bright and pitched in the music's key family
 *   (C/A pentatonic), so stacking them never sounds sour.
 * - Repeats are fought with variant pools (2-5 renders per sound, different
 *   seeds and contours) plus runtime pitch/gain jitter (SoundDef.pitchVar,
 *   gainVar).
 * - Loops are crossfaded seamlessly and sized at odd lengths so beds made of
 *   two loops never line up the same way twice.
 */
import {
  applyEnv, brown, envAD, envAHR, filter, fm, isStereo, makeLoop, midiHz, mixInto, mono, normalize, onePole,
  osc, pink, rng, hashStr, saturate, stereo, struck, trim, white, withRoom,
} from './dsp.ts';
import type { Mono, Rendered, Stereo } from './dsp.ts';
import { EMOTE_SOUNDS } from './emoteSounds.ts';

export type Bus = 'sfx' | 'amb' | 'ui' | 'music';

export interface SoundDef {
  /** How many renders (seeds) make the variation pool. */
  variants: number;
  loop?: boolean;
  render(sr: number, r: () => number, v: number): Rendered;
  /** Base playback gain (linear). */
  gain: number;
  bus: Bus;
  /** Most simultaneous instances (oldest is stolen). */
  maxInst?: number;
  /** Random playback-rate spread, +- fraction. */
  pitchVar?: number;
  /** Random gain spread, +- dB. */
  gainVar?: number;
  /** Seconds before the same sound may start again. */
  minGap?: number;
  /** Higher survives voice stealing. 0..3. */
  priority?: number;
  /** Bake and play on the LOW tier too (default true). */
  low?: boolean;
  /** Music sampler root note (MIDI) for instrument renders. */
  root?: number;
  /** Dark beds (wind, water, crowd): baked at half the sample rate, half the memory. */
  half?: boolean;
}

/* ---------------- helpers ---------------- */

const GLOCK: readonly (readonly [number, number, number])[] = [[1, 1, 1.3], [2.76, 0.32, 0.42], [5.4, 0.12, 0.16], [8.93, 0.05, 0.07]];
const MARIMBA: readonly (readonly [number, number, number])[] = [[1, 1, 0.5], [3.93, 0.22, 0.11], [9.2, 0.05, 0.035]];
const WOOD: readonly (readonly [number, number, number])[] = [[1, 1, 0.07], [2.57, 0.5, 0.04], [4.2, 0.3, 0.025], [6.1, 0.15, 0.015]];
const GLASS: readonly (readonly [number, number, number])[] = [[1, 1, 0.22], [2.98, 0.35, 0.08], [5.2, 0.15, 0.04]];

/** Filtered noise burst with an attack/decay envelope and a sweeping filter. */
function burst(x: Mono, sr: number, r: () => number, start: number, dur: number, type: 'lp' | 'hp' | 'bp', f0: number, f1: number, q: number, gain: number, attack = 0.005, kind: 'white' | 'pink' | 'brown' = 'white'): void {
  const n = Math.ceil((dur + attack + 0.02) * sr);
  const src = kind === 'pink' ? pink(n, r) : kind === 'brown' ? brown(n, r) : white(n, r);
  const tot = attack + dur;
  filter(src, sr, type, (t) => f0 * Math.pow(f1 / f0, Math.min(1, t / tot)), q);
  applyEnv(src, sr, (t) => envAD(t, attack, dur) * gain);
  mixInto(x, src, start * sr);
}

/** Tone with an exponential glide and AD envelope. */
function tone(x: Mono, sr: number, w: 'sine' | 'tri' | 'saw' | 'square' | 'pulse25', f0: number, f1: number, start: number, dur: number, gain: number, attack = 0.004): void {
  const seg = mono(attack + dur + 0.02, sr);
  osc(seg, sr, w, (t) => f0 * Math.pow(f1 / f0, Math.min(1, t / (attack + dur))), (t) => envAD(t, attack, dur) * gain);
  mixInto(x, seg, start * sr);
}

function bell(x: Mono, sr: number, f: number, start: number, gain: number, len = 1): void {
  struck(x, sr, f, GLOCK.map(([a, b, c]) => [a, b, c * len] as const), start, gain);
}

/** Sleigh-bell jingle: a little cluster of bright inharmonic pings. */
function jingle(x: Mono, sr: number, r: () => number, start: number, gain: number, n = 5): void {
  for (let i = 0; i < n; i++) {
    const f = 3800 + r() * 4200;
    struck(x, sr, f, [[1, 1, 0.09], [1.47, 0.6, 0.06], [2.09, 0.3, 0.04]], start + r() * 0.03, gain * (0.5 + r() * 0.5));
  }
  burst(x, sr, r, start, 0.06, 'hp', 7000, 5000, 0.7, gain * 0.25, 0.002);
}

/** Stereo shimmer: chord partials with tremolo, spread across the field. */
function shimmer(out: Stereo, sr: number, r: () => number, freqs: readonly number[], start: number, dur: number, gain: number, trem = 7): void {
  freqs.forEach((f, i) => {
    const seg = mono(dur + 0.05, sr);
    const ph = r();
    osc(seg, sr, 'sine', f * (1 + (r() - 0.5) * 0.003), (t) => envAHR(t, 0.04 + i * 0.03, dur * 0.4, dur * 0.6 - i * 0.03) * gain * (0.75 + 0.25 * Math.sin(2 * Math.PI * (trem * t + ph))));
    mixInto(out, seg, start * sr, 1, (i / Math.max(1, freqs.length - 1)) * 1.4 - 0.7);
  });
}

/** The seal voice: a pulse source through two vowel formants, with a pitch contour. */
function sealVoice(x: Mono, sr: number, r: () => number, start: number, f0: number, contour: readonly (readonly [number, number])[], dur: number, gain: number, vowel: readonly [number, number] = [700, 1150]): void {
  const n = Math.ceil((dur + 0.03) * sr);
  const src = new Float32Array(n);
  const vib = 14 + r() * 8;
  const at = (t: number): number => {
    const k = t / dur;
    for (let i = 1; i < contour.length; i++) {
      const [ka, va] = contour[i - 1]!; const [kb, vb] = contour[i]!;
      if (k <= kb) return va + (vb - va) * ((k - ka) / Math.max(1e-6, kb - ka));
    }
    return contour[contour.length - 1]![1];
  };
  osc(src, sr, 'pulse25', (t) => f0 * at(t) * (1 + 0.03 * Math.sin(2 * Math.PI * vib * t)), (t) => envAHR(t, 0.012, dur * 0.45, dur * 0.5));
  const a = filter(src.slice(), sr, 'bp', vowel[0], 5);
  const b = filter(src.slice(), sr, 'bp', vowel[1], 7);
  const breath = white(n, r);
  filter(breath, sr, 'bp', 1600, 1.5);
  const outSeg = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    outSeg[i] = a[i]! * 0.9 + b[i]! * 0.55 + breath[i]! * 0.08 * envAHR(t, 0.01, dur * 0.3, dur * 0.5) + src[i]! * 0.05;
  }
  onePole(outSeg, sr, 6000);
  mixInto(x, outSeg, start * sr, gain);
}

/** Crowd: many murmuring "voices" (formant-filtered noise with syllable-rate AM), stereo. */
function crowd(out: Stereo, sr: number, r: () => number, dur: number, voices: number, gain: number, level: (t: number) => number, excite = 0): void {
  const n = Math.ceil(dur * sr);
  for (let v = 0; v < voices; v++) {
    const src = pink(n, r);
    const fa = 380 + r() * 300, fb = 900 + r() * 700;
    const a = filter(src.slice(), sr, 'bp', fa, 3);
    const b = filter(src, sr, 'bp', fb, 4);
    const rate = 2.5 + r() * 3.5 + excite * 2;
    const ph = r() * 10;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const syl = Math.max(0, Math.sin(2 * Math.PI * (rate * t + ph)) * 0.6 + Math.sin(2 * Math.PI * (rate * 0.37 * t + ph * 1.7)) * 0.5);
      a[i] = (a[i]! + b[i]! * 0.6) * syl * level(t);
    }
    mixInto(out, a, 0, gain / Math.sqrt(voices), (r() * 2 - 1) * 0.85);
  }
}

/** Smooth random curve (gusts), values 0..1, knots every `step` s. */
function gusts(r: () => number, dur: number, step: number): (t: number) => number {
  const k: number[] = [];
  for (let i = 0; i <= Math.ceil(dur / step) + 2; i++) k.push(r());
  return (t) => {
    const p = t / step, i = Math.floor(p), f = p - i;
    const a = k[i] ?? 0, b = k[i + 1] ?? 0;
    return a + (b - a) * (0.5 - 0.5 * Math.cos(Math.PI * f));
  };
}

const st = (sr: number, sec: number): Stereo => stereo(sec, sr);
const fin = <T extends Rendered>(x: T, sr: number, to = 0.9): T => normalize(trim(x, sr), to);

/* ---------------- the library ---------------- */

export const SOUNDS = {
  /* ---- belly slide ---- */
  slide: {
    variants: 1, loop: true, bus: 'sfx', gain: 0.5, priority: 3,
    render(sr, r) {
      const len = 3.7, xf = 0.35, n = Math.ceil((len + xf) * sr);
      const x = pink(n, r);
      filter(x, sr, 'bp', 2100, 0.55);
      filter(x, sr, 'hp', 350);
      // granular crunch: snow packing under the belly
      const g = new Float32Array(n);
      let next = 0;
      for (let i = 0; i < n; i++) {
        if (i >= next) { next = i + Math.floor(sr * (0.012 + r() * 0.035)); g[i] = 0.4 + r() * 0.8; }
      }
      let e = 0;
      for (let i = 0; i < n; i++) { e = Math.max(g[i]!, e * Math.exp(-1 / (0.012 * sr))); x[i]! *= 0.65 + 0.45 * e; }
      const rumble = brown(n, r);
      filter(rumble, sr, 'lp', 260);
      mixInto(x, rumble, 0, 0.35);
      return normalize(makeLoop(x, sr, xf), 0.8);
    },
  },
  ice: {
    variants: 1, loop: true, bus: 'sfx', gain: 0.42, priority: 3,
    render(sr, r) {
      const len = 3.1, xf = 0.3, n = Math.ceil((len + xf) * sr);
      const x = white(n, r);
      filter(x, sr, 'bp', 3600, 1.1);
      const ring = white(n, r);
      const ring2 = ring.slice();
      filter(ring, sr, 'bp', (t) => 2900 + 120 * Math.sin(t * 2.1), 30);
      filter(ring2, sr, 'bp', (t) => 4400 + 160 * Math.sin(t * 1.3 + 1), 34);
      mixInto(x, ring, 0, 2.2);
      mixInto(x, ring2, 0, 1.6);
      return normalize(makeLoop(x, sr, xf), 0.8);
    },
  },
  swish: {
    variants: 4, bus: 'sfx', gain: 0.45, pitchVar: 0.06, gainVar: 1.5, minGap: 0.08, maxInst: 2, priority: 1,
    render(sr, r, v) {
      const x = mono(0.4, sr);
      const peakF = 2600 + v * 350;
      burst(x, sr, r, 0, 0.22, 'bp', 900, peakF, 1.3, 0.9, 0.05, 'pink');
      burst(x, sr, r, 0.06, 0.2, 'hp', 5000, 3000, 0.7, 0.25, 0.01);
      return fin(x, sr);
    },
  },

  /* a hop (Space): a short springy rise and a puff of snow off the belly */
  hop: {
    variants: 2, bus: 'sfx', gain: 0.42, pitchVar: 0.05, minGap: 0.08, maxInst: 2, priority: 1,
    render(sr, r, v) {
      const x = mono(0.35, sr);
      tone(x, sr, 'sine', 230 + v * 20, 520 + v * 40, 0, 0.12, 0.55, 0.004);
      burst(x, sr, r, 0, 0.12, 'bp', 1400, 2600, 1.1, 0.5, 0.01, 'pink');
      return fin(x, sr);
    },
  },

  /* ---- boost ---- */
  'boost-start': {
    variants: 2, bus: 'sfx', gain: 0.55, pitchVar: 0.02, priority: 3,
    render(sr, r, v) {
      const out = st(sr, 1.3);
      const w = mono(1.3, sr);
      burst(w, sr, r, 0, 0.55, 'bp', 280, 3600, 1.4, 1, 0.07, 'pink');
      tone(w, sr, 'sine', 95, 42, 0, 0.25, 0.7, 0.01);
      mixInto(out, w, 0, 0.85);
      // the teal shimmer: a quick A-major pentatonic sweep, bells spread wide
      const notes = v ? [81, 85, 88, 92, 93] : [81, 83, 85, 88, 93];
      notes.forEach((m, i) => {
        const b = mono(1, sr);
        bell(b, sr, midiHz(m), 0, 0.22, 0.6);
        mixInto(out, b, (0.05 + i * 0.045) * sr, 1, -0.6 + i * 0.3);
      });
      shimmer(out, sr, r, [midiHz(93), midiHz(97), midiHz(100)], 0.12, 0.9, 0.05, 9);
      return fin(withRoom(out, sr, 0.18, 0.5, 0.4, 0.5), sr);
    },
  },
  'boost-loop': {
    variants: 1, loop: true, bus: 'sfx', gain: 0.3, priority: 3,
    render(sr, r) {
      const len = 2, xf = 0.25, n = Math.ceil((len + xf) * sr);
      const out = { L: new Float32Array(n), R: new Float32Array(n) };
      for (const ch of [out.L, out.R]) {
        const x = pink(n, r);
        filter(x, sr, 'bp', (t) => 1500 + 500 * Math.sin(2 * Math.PI * t), 0.9);
        mixInto(ch, x, 0, 0.8);
      }
      // airy teal chord (A, E, C#) with a gentle 6 Hz flutter
      const chord = [midiHz(81), midiHz(88), midiHz(85) * 2];
      chord.forEach((f, i) => {
        const seg = new Float32Array(n);
        osc(seg, sr, 'sine', f, (t) => 0.06 * (0.7 + 0.3 * Math.sin(2 * Math.PI * 6 * t + i)));
        mixInto(out, seg, 0, 1, i - 1);
      });
      return normalize(makeLoop(out, sr, xf), 0.75);
    },
  },
  'boost-end': {
    variants: 1, bus: 'sfx', gain: 0.4, priority: 2,
    render(sr, r) {
      const x = mono(0.7, sr);
      burst(x, sr, r, 0, 0.45, 'bp', 2600, 380, 1.2, 0.8, 0.02, 'pink');
      bell(x, sr, midiHz(88), 0.02, 0.12, 0.4);
      bell(x, sr, midiHz(81), 0.1, 0.1, 0.5);
      return fin(x, sr, 0.8);
    },
  },
  'super-start': {
    variants: 1, bus: 'sfx', gain: 0.6, priority: 3,
    render(sr, r) {
      const out = st(sr, 2);
      const w = mono(1.4, sr);
      burst(w, sr, r, 0, 0.6, 'bp', 240, 4200, 1.5, 1, 0.06, 'pink');
      tone(w, sr, 'sine', 110, 40, 0, 0.3, 0.8, 0.01);
      mixInto(out, w, 0, 0.8);
      // golden fanfare arpeggio: brassy saw through a lowpass, plus bells
      [72, 76, 79, 84, 88].forEach((m, i) => {
        const b = mono(0.8, sr);
        osc(b, sr, 'saw', midiHz(m), (t) => envAD(t, 0.01, 0.35) * 0.3);
        filter(b, sr, 'lp', (t) => 900 + 3000 * Math.exp(-t * 6), 0.9);
        bell(b, sr, midiHz(m + 12), 0, 0.25, 0.7);
        mixInto(out, b, (i * 0.06) * sr, 1, -0.5 + i * 0.25);
      });
      const j = mono(1.4, sr);
      for (let k = 0; k < 6; k++) jingle(j, sr, r, 0.15 + k * 0.09, 0.22 - k * 0.02);
      mixInto(out, j, 0, 1, 0.3);
      shimmer(out, sr, r, [midiHz(96), midiHz(100), midiHz(103), midiHz(107)], 0.3, 1.2, 0.05);
      return fin(withRoom(out, sr, 0.22, 0.6, 0.4, 0.7), sr);
    },
  },
  'super-loop': {
    variants: 1, loop: true, bus: 'sfx', gain: 0.3, priority: 3,
    render(sr, r) {
      const len = 2, xf = 0.25, n = Math.ceil((len + xf) * sr);
      const out = { L: new Float32Array(n), R: new Float32Array(n) };
      for (const ch of [out.L, out.R]) {
        const x = pink(n, r);
        filter(x, sr, 'bp', (t) => 2000 + 700 * Math.sin(2 * Math.PI * t), 0.9);
        mixInto(ch, x, 0, 0.7);
      }
      [midiHz(84), midiHz(88), midiHz(91), midiHz(95)].forEach((f, i) => {
        const seg = new Float32Array(n);
        osc(seg, sr, 'sine', f, (t) => 0.05 * (0.7 + 0.3 * Math.sin(2 * Math.PI * 8 * t + i * 1.3)));
        mixInto(out, seg, 0, 1, i / 1.5 - 1);
      });
      const j = new Float32Array(n);
      for (let k = 0; k < 16; k++) jingle(j, sr, r, (k / 16) * len, 0.08, 3);
      mixInto(out, j, 0, 1, 0);
      return normalize(makeLoop(out, sr, xf), 0.75);
    },
  },

  /* ---- bumps and the seal voice ---- */
  thud: {
    variants: 3, bus: 'sfx', gain: 0.7, pitchVar: 0.07, gainVar: 1.5, minGap: 0.05, maxInst: 3, priority: 2,
    render(sr, r, v) {
      const x = mono(0.45, sr);
      tone(x, sr, 'sine', 130 + v * 15, 52, 0, 0.18, 1, 0.004);
      burst(x, sr, r, 0, 0.05, 'lp', 1400, 300, 0.8, 0.5, 0.001);
      // blubbery wobble: belly fat
      const wob = mono(0.3, sr);
      osc(wob, sr, 'sine', 190 + v * 20, (t) => envAD(t, 0.005, 0.2) * 0.35 * (0.6 + 0.4 * Math.sin(2 * Math.PI * 28 * t)));
      mixInto(x, wob, 0.01 * sr);
      burst(x, sr, r, 0.005, 0.08, 'bp', 700, 500, 2, 0.25, 0.003);
      return fin(saturate(x, 1.6), sr);
    },
  },
  squeak: {
    variants: 5, bus: 'sfx', gain: 0.45, pitchVar: 0.08, gainVar: 1.5, minGap: 0.12, maxInst: 2, priority: 2,
    render(sr, r, v) {
      const x = mono(0.45, sr);
      const f0 = 430 + v * 45 + r() * 30;
      const contours: (readonly (readonly [number, number])[])[] = [
        [[0, 0.95], [0.2, 1.35], [1, 0.8]],
        [[0, 1.1], [0.3, 1.25], [1, 0.75]],
        [[0, 0.9], [0.5, 1.3], [1, 1.05]],
        [[0, 1.2], [1, 0.7]],
        [[0, 1], [0.15, 1.3], [0.6, 1.1], [1, 0.85]],
      ];
      const vowels: readonly (readonly [number, number])[] = [[700, 1150], [620, 1000], [800, 1300], [560, 950], [720, 1250]];
      const dur = 0.13 + r() * 0.06;
      sealVoice(x, sr, r, 0, f0, contours[v % contours.length]!, dur, 1, vowels[v % vowels.length]!);
      if (v === 4) sealVoice(x, sr, r, dur + 0.04, f0 * 1.08, [[0, 1.1], [1, 0.8]], 0.09, 0.7);
      return fin(x, sr, 0.85);
    },
  },

  /* ---- fish ---- */
  fish: {
    variants: 3, bus: 'sfx', gain: 0.5, pitchVar: 0.0, gainVar: 1, minGap: 0.04, maxInst: 3, priority: 2,
    render(sr, r, v) {
      const out = st(sr, 1.1);
      const x = mono(1, sr);
      tone(x, sr, 'sine', 700, 1700, 0, 0.03, 0.35, 0.002);
      const pairs: readonly (readonly [number, number])[] = [[88, 95], [86, 93], [91, 98]];
      const [a, b] = pairs[v % 3]!;
      bell(x, sr, midiHz(a), 0.02, 0.5, 0.45);
      bell(x, sr, midiHz(b), 0.075, 0.45, 0.55);
      mixInto(out, x, 0);
      jingle(out.R, sr, r, 0.08, 0.06, 3);
      return fin(withRoom(out, sr, 0.15, 0.4, 0.5, 0.5), sr);
    },
  },
  'teal-fish': {
    variants: 1, bus: 'sfx', gain: 0.55, priority: 3,
    render(sr, r) {
      const out = st(sr, 1.8);
      [81, 85, 88, 92, 97].forEach((m, i) => {
        const b = mono(1.4, sr);
        bell(b, sr, midiHz(m), 0, 0.42 - i * 0.04, 0.9);
        mixInto(out, b, (i * 0.065) * sr, 1, -0.6 + i * 0.3);
      });
      const pad = mono(1.6, sr);
      osc(pad, sr, 'tri', midiHz(69), (t) => envAHR(t, 0.05, 0.4, 0.9) * 0.1);
      osc(pad, sr, 'tri', midiHz(76), (t) => envAHR(t, 0.08, 0.35, 0.9) * 0.08);
      mixInto(out, pad, 0.1 * sr);
      shimmer(out, sr, r, [midiHz(100), midiHz(104), midiHz(107)], 0.25, 1, 0.05, 11);
      return fin(withRoom(out, sr, 0.25, 0.6, 0.4, 0.8), sr);
    },
  },

  /*
   * ---- Kaspa coin ----
   * The classic two-note coin, in the key family: a short bright tick, then a
   * fourth above that rings like a small bell, with a pinch of sparkle. Short
   * (0.35 s) and light so a line of coins reads as a quick run; race.ts steps
   * the pitch up through a line.
   */
  coin: {
    variants: 2, bus: 'sfx', gain: 0.36, gainVar: 0.8, minGap: 0.03, maxInst: 4, priority: 2,
    render(sr, r, v) {
      const out = st(sr, 0.7);
      const x = mono(0.6, sr);
      const [a, b] = v === 0 ? [88, 93] : [91, 96]; // E6 -> A6, G6 -> C7
      tone(x, sr, 'pulse25', midiHz(a), midiHz(a), 0, 0.04, 0.12, 0.001);
      tone(x, sr, 'sine', midiHz(a), midiHz(a), 0, 0.045, 0.3, 0.001);
      bell(x, sr, midiHz(b), 0.045, 0.45, 0.42);
      tone(x, sr, 'sine', midiHz(b + 12), midiHz(b + 12), 0.05, 0.16, 0.05, 0.002);
      mixInto(out, x, 0);
      jingle(out.L, sr, r, 0.06, 0.03, 2);
      return fin(withRoom(out, sr, 0.12, 0.35, 0.5, 0.45), sr);
    },
  },

  /*
   * ---- Final sprint DAG storm ----
   * storm-start (everyone): a low swell, two detuned low triangles and filtered air that rise and
   * open up over 1.6 s, with a soft high shimmer on top. storm-charge (receivers): a rising whoosh
   * into the coin's bell family, a fifth higher, so it reads as "a charge for you".
   */
  'storm-start': {
    variants: 1, bus: 'sfx', gain: 0.5, priority: 3, minGap: 1,
    render(sr, r) {
      const out = st(sr, 2.6);
      for (const [ch, det] of [[out.L, 0.996], [out.R, 1.004]] as const) {
        const x = mono(2.5, sr);
        osc(x, sr, 'tri', (t) => midiHz(45) * det * (1 + 0.03 * Math.min(1, t / 1.4)), (t) => envAHR(t, 1.2, 0.3, 0.9) * 0.32);
        osc(x, sr, 'tri', (t) => midiHz(52) * det * (1 + 0.03 * Math.min(1, t / 1.4)), (t) => envAHR(t, 1.3, 0.25, 0.9) * 0.2);
        burst(x, sr, r, 0, 1.6, 'bp', 300, 2400, 0.8, 0.22, 1.1, 'pink');
        mixInto(ch, x, 0);
      }
      shimmer(out, sr, r, [midiHz(88), midiHz(93), midiHz(100)], 0.9, 1.4, 0.035, 9);
      return fin(withRoom(out, sr, 0.3, 0.7, 0.4, 0.8), sr);
    },
  },
  'storm-charge': {
    variants: 1, bus: 'sfx', gain: 0.5, priority: 3, minGap: 0.5,
    render(sr, r) {
      const out = st(sr, 1.6);
      const x = mono(1.5, sr);
      burst(x, sr, r, 0, 0.5, 'bp', 500, 4200, 1.2, 0.45, 0.35, 'pink');
      tone(x, sr, 'sine', midiHz(69), midiHz(81), 0.05, 0.45, 0.16, 0.3);
      bell(x, sr, midiHz(93), 0.5, 0.42, 0.7);
      bell(x, sr, midiHz(100), 0.58, 0.36, 0.8);
      mixInto(out, x, 0);
      jingle(out.R, sr, r, 0.55, 0.05, 4);
      return fin(withRoom(out, sr, 0.2, 0.5, 0.45, 0.6), sr);
    },
  },

  /* ---- obstacles ---- */
  'ice-shatter': {
    variants: 3, bus: 'sfx', gain: 0.85, pitchVar: 0.08, gainVar: 1.5, minGap: 0.04, maxInst: 3, priority: 2,
    render(sr, r, v) {
      const x = mono(0.9, sr);
      burst(x, sr, r, 0, 0.06, 'hp', 4500, 2000, 0.7, 0.9, 0.001);
      burst(x, sr, r, 0.008, 0.14, 'bp', 2800, 900, 2.2, 0.6, 0.002);
      tone(x, sr, 'tri', 220 - v * 20, 80, 0, 0.09, 0.4, 0.002);
      // the crack's glassy body: a few inharmonic ice modes
      for (let k = 0; k < 3; k++) struck(x, sr, 1500 + r() * 2500, GLASS, 0.003, 0.18);
      // shards tinkling away
      let t = 0.04;
      for (let i = 0; i < 11; i++) {
        t += 0.02 + r() * 0.035;
        struck(x, sr, 3000 + r() * 4500, GLASS.map(([a, b, c]) => [a, b, c * (0.4 + r() * 0.5)] as const), t, 0.16 * (1 - i / 13));
      }
      return fin(x, sr);
    },
  },
  'snow-whump': {
    variants: 3, bus: 'sfx', gain: 0.65, pitchVar: 0.07, gainVar: 1.5, minGap: 0.04, maxInst: 3, priority: 2,
    render(sr, r, v) {
      const x = mono(0.7, sr);
      tone(x, sr, 'sine', 120 + v * 10, 40, 0, 0.22, 1, 0.006);
      burst(x, sr, r, 0, 0.26, 'lp', 1500, 160, 0.8, 0.85, 0.01, 'pink');
      burst(x, sr, r, 0.02, 0.2, 'bp', 2400, 1000, 1.2, 0.3, 0.015);
      // powder settling: sparse soft grains
      const tail = mono(0.6, sr);
      for (let i = 0; i < 26; i++) burst(tail, sr, r, 0.05 + r() * 0.4, 0.015 + r() * 0.03, 'hp', 4000, 3000, 0.7, 0.12 * (1 - i / 30), 0.002);
      mixInto(x, tail, 0);
      return fin(x, sr);
    },
  },
  'log-thump': {
    variants: 2, bus: 'sfx', gain: 0.65, pitchVar: 0.06, gainVar: 1.5, minGap: 0.05, maxInst: 2, priority: 2,
    render(sr, r, v) {
      const x = mono(0.6, sr);
      struck(x, sr, 150 + v * 25, WOOD.map(([a, b, c]) => [a, b, c * 3] as const), 0, 0.9);
      struck(x, sr, 620 + v * 60, WOOD, 0.002, 0.3);
      tone(x, sr, 'sine', 110, 45, 0, 0.16, 0.6, 0.003);
      burst(x, sr, r, 0, 0.03, 'bp', 2500, 1500, 1.5, 0.35, 0.001);
      return fin(saturate(x, 1.3), sr);
    },
  },
  'rock-thud': {
    variants: 2, bus: 'sfx', gain: 0.85, pitchVar: 0.06, gainVar: 1.5, minGap: 0.05, maxInst: 2, priority: 2,
    render(sr, r) {
      const x = mono(0.7, sr);
      tone(x, sr, 'sine', 90, 36, 0, 0.25, 1, 0.003);
      burst(x, sr, r, 0, 0.1, 'lp', 900, 200, 0.8, 0.6, 0.002, 'brown');
      for (let i = 0; i < 14; i++) burst(x, sr, r, 0.01 + r() * 0.18, 0.012, 'bp', 500 + r() * 900, 400, 3, 0.25, 0.001);
      return fin(x, sr);
    },
  },

  /* ---- mishaps ---- */
  spin: {
    variants: 2, bus: 'sfx', gain: 0.5, pitchVar: 0.04, minGap: 0.3, maxInst: 1, priority: 3,
    render(sr, r, v) {
      const out = st(sr, 1.4);
      const w = mono(0.9, sr);
      const n = w.length;
      const src = pink(n, r);
      const rate = 8 + v;
      filter(src, sr, 'bp', (t) => 900 + 700 * Math.sin(2 * Math.PI * rate * t) * Math.exp(-t * 1.5), 2);
      applyEnv(src, sr, (t) => envAHR(t, 0.02, 0.3, 0.5) * 0.8);
      mixInto(w, src, 0);
      tone(w, sr, 'sine', 1500, 450, 0, 0.6, 0.18, 0.01);
      mixInto(out, w, 0);
      // dizzy tweets circling the head
      for (let i = 0; i < 3; i++) {
        const b = mono(0.2, sr);
        fm(b, sr, 2900 + i * 300, 1.5, (t) => 2 * Math.exp(-t * 20), (t) => envAD(t, 0.004, 0.07) * 0.13);
        mixInto(out, b, (0.6 + i * 0.13) * sr, 1, Math.sin(i * 2.2) * 0.8);
      }
      return fin(out, sr);
    },
  },
  faceplant: {
    variants: 1, bus: 'sfx', gain: 0.55, priority: 3,
    render(sr, r) {
      const x = mono(1, sr);
      const b = mono(0.7, sr);
      osc(b, sr, 'sine', (t) => (390 - 260 * Math.min(1, t / 0.5)) * (1 + 0.08 * Math.sin(2 * Math.PI * 14 * t)), (t) => envAD(t, 0.005, 0.5) * 0.55);
      mixInto(x, b, 0);
      burst(x, sr, r, 0.02, 0.18, 'lp', 1300, 200, 0.8, 0.5, 0.004, 'pink');
      sealVoice(x, sr, r, 0.18, 330, [[0, 1.1], [0.3, 1.2], [1, 0.7]], 0.22, 0.45, [600, 950]);
      return fin(x, sr);
    },
  },

  /* ---- water ---- */
  splash: {
    variants: 2, bus: 'sfx', gain: 0.9, pitchVar: 0.05, minGap: 0.2, priority: 3,
    render(sr, r) {
      const out = st(sr, 1.4);
      const x = mono(1.3, sr);
      tone(x, sr, 'sine', 160, 60, 0, 0.12, 0.6, 0.002);
      burst(x, sr, r, 0, 0.08, 'lp', 2500, 600, 0.7, 0.7, 0.002);
      burst(x, sr, r, 0.01, 0.55, 'bp', 1300, 700, 0.9, 0.55, 0.02, 'pink');
      mixInto(out, x, 0);
      for (let i = 0; i < 16; i++) {
        const b = mono(0.08, sr);
        const f = 500 + r() * 900;
        osc(b, sr, 'sine', (t) => f * (1 + t * 25), (t) => envAD(t, 0.002, 0.03) * 0.12);
        mixInto(out, b, (0.08 + r() * 0.7) * sr, 1, r() * 1.6 - 0.8);
      }
      return fin(out, sr);
    },
  },
  surface: {
    variants: 2, bus: 'sfx', gain: 0.75, pitchVar: 0.05, minGap: 0.2, priority: 2,
    render(sr, r) {
      const x = mono(0.8, sr);
      burst(x, sr, r, 0, 0.3, 'bp', 1500, 900, 1, 0.6, 0.01, 'pink');
      tone(x, sr, 'sine', 300, 900, 0.02, 0.06, 0.3, 0.003);
      burst(x, sr, r, 0.18, 0.12, 'bp', 1100, 900, 1.5, 0.25, 0.02);
      return fin(x, sr);
    },
  },
  bubbles: {
    half: true, variants: 1, loop: true, bus: 'amb', gain: 0.4,
    render(sr, r) {
      const len = 3.3, xf = 0.3;
      const out = st(sr, len + xf);
      for (const ch of [out.L, out.R]) {
        const x = brown(ch.length, r);
        filter(x, sr, 'lp', 220);
        mixInto(ch, x, 0, 0.5);
      }
      for (let i = 0; i < 22; i++) {
        const b = mono(0.08, sr);
        const f = 350 + r() * 700;
        osc(b, sr, 'sine', (t) => f * (1 + t * 18), (t) => envAD(t, 0.003, 0.04) * 0.25);
        mixInto(out, b, r() * len * sr, 1, r() * 1.6 - 0.8);
      }
      return normalize(makeLoop(out, sr, xf), 0.7);
    },
  },
  waterfall: {
    half: true, variants: 1, loop: true, bus: 'amb', gain: 0.55,
    render(sr, r) {
      const len = 4.3, xf = 0.4;
      const out = st(sr, len + xf);
      for (const ch of [out.L, out.R]) {
        const a = pink(ch.length, r);
        filter(a, sr, 'lp', 2800);
        filter(a, sr, 'hp', 120);
        const b = brown(ch.length, r);
        filter(b, sr, 'lp', 180);
        mixInto(ch, a, 0, 0.8);
        mixInto(ch, b, 0, 0.6);
      }
      return normalize(makeLoop(out, sr, xf), 0.8);
    },
  },

  /* ---- Seal Train ---- */
  link: {
    variants: 2, bus: 'sfx', gain: 0.5, pitchVar: 0.03, minGap: 0.15, priority: 2,
    render(sr, r, v) {
      const x = mono(0.6, sr);
      struck(x, sr, 1800 + v * 120, WOOD, 0, 0.5);
      struck(x, sr, 1400 + v * 100, WOOD, 0.055, 0.6);
      tone(x, sr, 'sine', 230, 110, 0.05, 0.06, 0.4, 0.002);
      bell(x, sr, midiHz(86 + v * 2), 0.065, 0.3, 0.35);
      return fin(x, sr);
    },
  },
  rope: {
    variants: 1, loop: true, bus: 'sfx', gain: 0.22, priority: 2,
    render(sr, r) {
      const len = 2, xf = 0.25, n = Math.ceil((len + xf) * sr);
      const x = new Float32Array(n);
      osc(x, sr, 'saw', 110, (t) => 0.35 * (0.8 + 0.2 * Math.sin(2 * Math.PI * t)));
      osc(x, sr, 'saw', 165.5, (t) => 0.2 * (0.8 + 0.2 * Math.sin(2 * Math.PI * t + 2)));
      osc(x, sr, 'sine', 220, 0.2);
      filter(x, sr, 'lp', 700, 1.2);
      const creak = white(n, r);
      filter(creak, sr, 'bp', 950, 9);
      mixInto(x, creak, 0, 0.5);
      return normalize(makeLoop(x, sr, xf), 0.7);
    },
  },
  sling: {
    variants: 2, bus: 'sfx', gain: 0.6, pitchVar: 0.03, minGap: 0.2, priority: 3,
    render(sr, r, v) {
      const out = st(sr, 1);
      const x = mono(1, sr);
      // twang: a plucked rope bending up as it lets go
      osc(x, sr, 'saw', (t) => (180 + v * 15) * (1 + 0.7 * Math.min(1, t / 0.25)), (t) => envAD(t, 0.002, 0.35) * 0.5);
      filter(x, sr, 'lp', (t) => 3000 * Math.exp(-t * 4) + 400, 2);
      burst(x, sr, r, 0.03, 0.4, 'bp', 400, 4200, 1.6, 0.7, 0.02, 'pink');
      mixInto(out, x, 0);
      [76, 81, 88].forEach((m, i) => {
        const b = mono(0.7, sr);
        bell(b, sr, midiHz(m + 12), 0, 0.18, 0.5);
        mixInto(out, b, (0.12 + i * 0.05) * sr, 1, -0.5 + i * 0.5);
      });
      return fin(out, sr);
    },
  },

  /* ---- race flow ---- */
  beep: {
    variants: 1, bus: 'ui', gain: 0.55, priority: 3,
    render(sr) {
      const x = mono(0.6, sr);
      struck(x, sr, midiHz(81), MARIMBA, 0, 0.8);
      bell(x, sr, midiHz(93), 0, 0.25, 0.4);
      return fin(x, sr);
    },
  },
  go: {
    variants: 1, bus: 'ui', gain: 0.6, priority: 3,
    render(sr, r) {
      const out = st(sr, 1.6);
      // a cute party horn: three saws per note through an opening lowpass
      [69, 73, 76, 81].forEach((m, i) => {
        const b = mono(1, sr);
        for (const d of [-0.004, 0, 0.004]) osc(b, sr, 'saw', midiHz(m) * (1 + d), (t) => envAHR(t, 0.02, 0.35, 0.4) * 0.16);
        filter(b, sr, 'lp', (t) => 700 + 2600 * Math.min(1, t / 0.12) * Math.exp(-t * 2), 1.1);
        mixInto(out, b, 0, 1, -0.45 + i * 0.3);
      });
      [93, 97, 100, 105].forEach((m, i) => { const b = mono(1, sr); bell(b, sr, midiHz(m), 0, 0.2, 0.7); mixInto(out, b, (i * 0.04) * sr, 1, i * 0.4 - 0.6); });
      const j = mono(1, sr);
      jingle(j, sr, r, 0, 0.3, 6);
      jingle(j, sr, r, 0.12, 0.2, 4);
      mixInto(out, j, 0);
      return fin(withRoom(out, sr, 0.15, 0.6, 0.4, 0.6), sr);
    },
  },
  split: {
    variants: 1, bus: 'ui', gain: 0.4, priority: 2,
    render(sr) {
      const x = mono(0.6, sr);
      struck(x, sr, 1250, WOOD, 0, 0.6);
      bell(x, sr, midiHz(95), 0.05, 0.35, 0.4);
      bell(x, sr, midiHz(100), 0.1, 0.25, 0.4);
      return fin(x, sr);
    },
  },
  fanfare: {
    variants: 2, bus: 'sfx', gain: 0.6, priority: 3,
    render(sr, r, v) {
      const win = v === 1;
      const out = st(sr, 3);
      const seq: readonly (readonly [number, number, number])[] = win
        ? [[67, 0, 0.12], [72, 0.11, 0.12], [76, 0.22, 0.12], [79, 0.33, 0.25], [76, 0.55, 0.1], [79, 0.66, 0.9]]
        : [[67, 0, 0.12], [72, 0.12, 0.12], [76, 0.24, 0.6]];
      for (const [m, t, d] of seq) {
        const b = mono(d + 0.6, sr);
        for (const det of [-0.005, 0, 0.005]) osc(b, sr, 'saw', midiHz(m) * (1 + det), (tt) => envAHR(tt, 0.015, d, 0.25) * 0.13);
        osc(b, sr, 'square', midiHz(m - 12), (tt) => envAHR(tt, 0.015, d, 0.2) * 0.05);
        filter(b, sr, 'lp', (tt) => 1200 + 2200 * Math.exp(-tt * 3), 1);
        mixInto(out, b, t * sr, 1, 0);
        const bl = mono(1.2, sr);
        bell(bl, sr, midiHz(m + 24), 0, 0.12, 0.7);
        mixInto(out, bl, t * sr, 1, (r() - 0.5));
      }
      const end = win ? 0.66 : 0.24;
      const j = mono(2, sr);
      for (let k = 0; k < (win ? 10 : 5); k++) jingle(j, sr, r, end + k * 0.08, 0.16, 4);
      mixInto(out, j, 0, 1, 0.2);
      tone(out.L, sr, 'sine', 80, 40, end, 0.3, 0.4, 0.004);
      tone(out.R, sr, 'sine', 80, 40, end, 0.3, 0.4, 0.004);
      if (win) shimmer(out, sr, r, [midiHz(96), midiHz(100), midiHz(103), midiHz(108)], end + 0.1, 1.5, 0.05);
      return fin(withRoom(out, sr, 0.25, 0.7, 0.4, 0.6), sr);
    },
  },
  crowd: {
    half: true, variants: 1, loop: true, bus: 'amb', gain: 0.4,
    render(sr, r) {
      const len = 5.3, xf = 0.5;
      const out = st(sr, len + xf);
      crowd(out, sr, r, len + xf, 14, 1, () => 1);
      // a few far whistles and claps
      for (let i = 0; i < 9; i++) burst(r() < 0.5 ? out.L : out.R, sr, r, r() * len, 0.01, 'bp', 1600, 1500, 2, 0.25, 0.001);
      return normalize(makeLoop(out, sr, xf), 0.75);
    },
  },
  cheer: {
    half: true, variants: 1, bus: 'amb', gain: 0.55, priority: 3,
    render(sr, r) {
      const out = st(sr, 3.2);
      crowd(out, sr, r, 3.2, 18, 1, (t) => envAHR(t, 0.25, 1.4, 1.5), 1.5);
      for (let i = 0; i < 70; i++) {
        const t = Math.pow(r(), 0.7) * 2.6;
        burst(r() < 0.5 ? out.L : out.R, sr, r, t, 0.008, 'bp', 1200 + r() * 1200, 1000, 1.8, 0.22 * envAHR(t, 0.2, 1.2, 1.4), 0.001);
      }
      for (let i = 0; i < 4; i++) {
        const b = mono(0.5, sr);
        const f = 1700 + r() * 900;
        osc(b, sr, 'sine', (t) => f * (1 + 0.35 * Math.min(1, t / 0.15)), (t) => envAHR(t, 0.02, 0.15, 0.15) * 0.07);
        mixInto(out, b, (0.2 + r() * 1.2) * sr, 1, r() * 2 - 1);
      }
      return fin(out, sr, 0.85);
    },
  },
  dnf: {
    half: true, variants: 1, bus: 'sfx', gain: 0.38, priority: 3,
    render(sr, r) {
      const out = st(sr, 2.8);
      // a friendly "wah wah wah waah" on a muted horn, then a soft whistle
      const notes: readonly (readonly [number, number, number])[] = [[67, 0, 0.3], [66, 0.35, 0.3], [65, 0.7, 0.3], [64, 1.05, 0.9]];
      for (const [m, t, d] of notes) {
        const b = mono(d + 0.3, sr);
        osc(b, sr, 'saw', (tt) => midiHz(m) * (1 + (d > 0.5 ? 0.012 * Math.sin(2 * Math.PI * 5.5 * tt) * Math.min(1, tt / 0.3) : 0)), (tt) => envAHR(tt, 0.02, d, 0.15) * 0.3);
        filter(b, sr, 'bp', (tt) => 500 + 900 * (0.5 - 0.5 * Math.cos(Math.min(1, tt / Math.min(d, 0.3)) * Math.PI)), 3);
        mixInto(out, b, t * sr);
      }
      return fin(withRoom(out, sr, 0.2, 0.5, 0.4, 0.6), sr);
    },
  },
  whistle: {
    variants: 1, bus: 'sfx', gain: 0.2, priority: 3,
    render(sr, r) {
      const x = mono(0.9, sr);
      const n = x.length;
      osc(x, sr, 'sine', (t) => (t < 0.25 ? 2900 : 2600) * (1 + 0.01 * Math.sin(2 * Math.PI * 32 * t)), (t) => envAHR(t, 0.01, 0.55, 0.15) * 0.5 * (0.8 + 0.2 * Math.sin(2 * Math.PI * 32 * t)));
      const air = white(n, r);
      filter(air, sr, 'bp', 2800, 4);
      applyEnv(air, sr, (t) => envAHR(t, 0.01, 0.55, 0.15) * 0.1);
      mixInto(x, air, 0);
      return fin(x, sr, 0.8);
    },
  },
  ramp: {
    variants: 2, bus: 'sfx', gain: 0.4, pitchVar: 0.05, minGap: 0.2, priority: 1,
    render(sr, r) {
      const x = mono(0.6, sr);
      tone(x, sr, 'sine', 220, 660, 0, 0.18, 0.4, 0.004);
      burst(x, sr, r, 0, 0.35, 'bp', 600, 2600, 1.3, 0.6, 0.04, 'pink');
      return fin(x, sr);
    },
  },

  /* ---- the DAG trail: one glassy block-confirmed tick (pitched by the music) ---- */
  dag: {
    variants: 1, bus: 'sfx', gain: 0.14, root: 84, priority: 0, maxInst: 6,
    render(sr) {
      const x = mono(0.4, sr);
      struck(x, sr, midiHz(84), [[1, 1, 0.28], [3.0, 0.25, 0.07], [5.2, 0.08, 0.035]], 0, 1, 0.001);
      struck(x, sr, 5200, [[1, 0.12, 0.006]], 0, 1, 0.0005);
      return fin(x, sr);
    },
  },

  /* ---- interaction pack ---- */
  throw: {
    variants: 2, bus: 'sfx', gain: 0.45, pitchVar: 0.06, minGap: 0.1, priority: 2,
    render(sr, r, v) {
      const x = mono(0.5, sr);
      burst(x, sr, r, 0, 0.22, 'bp', 600, 2800, 1.4, 0.8, 0.03, 'pink');
      sealVoice(x, sr, r, 0, 520 + v * 40, [[0, 1], [1, 1.25]], 0.08, 0.3);
      return fin(x, sr);
    },
  },
  'snow-hit': {
    variants: 2, bus: 'sfx', gain: 0.6, pitchVar: 0.06, minGap: 0.06, priority: 2,
    render(sr, r, v) {
      const x = mono(0.7, sr);
      burst(x, sr, r, 0, 0.18, 'lp', 2200, 300, 0.8, 0.8, 0.003, 'pink');
      tone(x, sr, 'sine', 160, 60, 0, 0.12, 0.6, 0.003);
      for (let i = 0; i < 12; i++) burst(x, sr, r, 0.03 + r() * 0.2, 0.015, 'hp', 4200, 3000, 0.7, 0.1, 0.002);
      sealVoice(x, sr, r, 0.07, 360 + v * 30, [[0, 1.2], [0.3, 1.3], [1, 0.75]], 0.16, 0.45, [600, 950]);
      return fin(x, sr);
    },
  },
  'snow-puff': {
    variants: 2, bus: 'sfx', gain: 0.5, pitchVar: 0.08, minGap: 0.05, priority: 0,
    render(sr, r) {
      const x = mono(0.4, sr);
      burst(x, sr, r, 0, 0.22, 'lp', 1600, 400, 0.8, 0.8, 0.008, 'pink');
      return fin(x, sr);
    },
  },
  'knock-pop': {
    variants: 2, bus: 'sfx', gain: 0.5, pitchVar: 0.04, minGap: 0.1, priority: 2,
    render(sr, r, v) {
      const x = mono(1, sr);
      tone(x, sr, 'sine', 280, 950, 0, 0.04, 0.6, 0.001);
      burst(x, sr, r, 0, 0.025, 'bp', 1800, 1200, 2, 0.4, 0.001);
      [93, 88, 84].forEach((m, i) => bell(x, sr, midiHz(m - v * 2), 0.07 + i * 0.07, 0.22 - i * 0.04, 0.4));
      return fin(x, sr);
    },
  },
  revenge: {
    variants: 1, bus: 'sfx', gain: 0.55, priority: 3,
    render(sr, r) {
      const out = st(sr, 1.2);
      // a cheeky sting: minor stab, then the major answer
      const stab = (notes: readonly number[], t: number, d: number) => {
        const b = mono(d + 0.3, sr);
        for (const m of notes) for (const det of [-0.004, 0.004]) osc(b, sr, 'saw', midiHz(m) * (1 + det), (tt) => envAHR(tt, 0.008, d, 0.15) * 0.12);
        filter(b, sr, 'lp', (tt) => 600 + 2600 * Math.exp(-tt * 7), 1.3);
        mixInto(out, b, t * sr);
        tone(out.L, sr, 'sine', 110, 55, t, 0.14, 0.4, 0.003);
        tone(out.R, sr, 'sine', 110, 55, t, 0.14, 0.4, 0.003);
      };
      stab([57, 60, 64, 69], 0, 0.1);
      stab([57, 61, 64, 69], 0.16, 0.35);
      const b = mono(1, sr);
      bell(b, sr, midiHz(93), 0, 0.2, 0.5);
      bell(b, sr, midiHz(97), 0.05, 0.15, 0.5);
      mixInto(out, b, 0.16 * sr, 1, 0.3);
      return fin(withRoom(out, sr, 0.15, 0.5, 0.4, 0.5), sr);
    },
  },
  streak: {
    variants: 2, bus: 'sfx', gain: 0.45, minGap: 0.3, priority: 2,
    render(sr, r, v) {
      const out = st(sr, 1.3);
      const base = v ? 86 : 88;
      const a = mono(1.2, sr); bell(a, sr, midiHz(base), 0, 0.35, 0.8); mixInto(out, a, 0, 1, -0.4);
      const b = mono(1.2, sr); bell(b, sr, midiHz(base + 7), 0.08, 0.32, 0.8); mixInto(out, b, 0, 1, 0.4);
      const j = mono(1, sr); jingle(j, sr, r, 0.05, 0.12, 4); mixInto(out, j, 0);
      return fin(withRoom(out, sr, 0.2, 0.5, 0.4, 0.6), sr);
    },
  },
  thanks: {
    variants: 2, bus: 'sfx', gain: 0.24, minGap: 0.3, priority: 2,
    render(sr, r, v) {
      const x = mono(0.9, sr);
      // slide whistle "wheee-oop" and a kiss pop
      osc(x, sr, 'sine', (t) => (t < 0.32 ? 700 + 900 * (t / 0.32) : 1600 - 900 * Math.min(1, (t - 0.32) / 0.12)) * (1 + 0.012 * Math.sin(2 * Math.PI * 7 * t)), (t) => envAHR(t, 0.02, 0.36, 0.08) * 0.32);
      const air = white(x.length, r);
      filter(air, sr, 'bp', 1400, 2);
      applyEnv(air, sr, (t) => envAHR(t, 0.02, 0.36, 0.08) * 0.04);
      mixInto(x, air, 0);
      tone(x, sr, 'sine', 900 + v * 100, 2200, 0.55, 0.02, 0.4, 0.001);
      return fin(x, sr);
    },
  },
  pickup: {
    variants: 2, bus: 'sfx', gain: 0.4, pitchVar: 0.05, minGap: 0.1, priority: 2,
    render(sr, r) {
      const x = mono(0.5, sr);
      burst(x, sr, r, 0, 0.05, 'lp', 1400, 700, 0.8, 0.7, 0.003, 'pink');
      burst(x, sr, r, 0.08, 0.05, 'lp', 1600, 800, 0.8, 0.6, 0.003, 'pink');
      bell(x, sr, midiHz(84), 0.12, 0.2, 0.3);
      return fin(x, sr);
    },
  },

  /* ---- ambience ---- */
  'wind-light': {
    half: true, variants: 1, loop: true, bus: 'amb', gain: 0.32,
    render(sr, r) {
      const len = 6.7, xf = 0.6;
      const out = st(sr, len + xf);
      const g = gusts(r, len + xf, 1.3);
      for (const ch of [out.L, out.R]) {
        const a = pink(ch.length, r);
        filter(a, sr, 'bp', (t) => 500 + 450 * g(t), 0.7);
        applyEnv(a, sr, (t) => 0.45 + 0.55 * g(t));
        const w = white(ch.length, r);
        filter(w, sr, 'bp', (t) => 1050 + 250 * g(t + 0.4), 16);
        applyEnv(w, sr, (t) => 0.7 * g(t + 0.4));
        mixInto(ch, a, 0);
        mixInto(ch, w, 0, 0.9);
      }
      return normalize(makeLoop(out, sr, xf), 0.75);
    },
  },
  'wind-deep': {
    half: true, variants: 1, loop: true, bus: 'amb', gain: 0.36,
    render(sr, r) {
      const len = 7.3, xf = 0.6;
      const out = st(sr, len + xf);
      const g = gusts(r, len + xf, 1.7);
      for (const ch of [out.L, out.R]) {
        const a = brown(ch.length, r);
        filter(a, sr, 'lp', (t) => 280 + 260 * g(t), 0.9);
        applyEnv(a, sr, (t) => 0.5 + 0.5 * g(t));
        const howl = pink(ch.length, r);
        filter(howl, sr, 'bp', (t) => 300 + 140 * g(t + 0.7), 14);
        mixInto(ch, a, 0);
        mixInto(ch, howl, 0, 1.4);
      }
      return normalize(makeLoop(out, sr, xf), 0.75);
    },
  },
  'tunnel-wind': {
    half: true, variants: 1, loop: true, bus: 'amb', gain: 0.4,
    render(sr, r) {
      const len = 4.9, xf = 0.5;
      const out = st(sr, len + xf);
      const g = gusts(r, len + xf, 1.1);
      for (const ch of [out.L, out.R]) {
        const a = brown(ch.length, r);
        filter(a, sr, 'bp', (t) => 420 + 180 * g(t), 0.8);
        const w = pink(ch.length, r);
        filter(w, sr, 'bp', (t) => 860 + 90 * g(t + 0.5), 18);
        mixInto(ch, a, 0);
        mixInto(ch, w, 0, 1.6);
      }
      return normalize(makeLoop(out, sr, xf), 0.75);
    },
  },
  lake: {
    half: true, variants: 1, loop: true, bus: 'amb', gain: 0.35,
    render(sr, r) {
      const len = 6.1, xf = 0.5;
      const out = st(sr, len + xf);
      // a low hum with slow beating, and the "singing ice" chirps of a frozen lake
      osc(out.L, sr, 'sine', 55, (t) => 0.25 * (0.8 + 0.2 * Math.sin(t * 1.3)));
      osc(out.R, sr, 'sine', 55.4, (t) => 0.25 * (0.8 + 0.2 * Math.sin(t * 1.1)));
      osc(out.L, sr, 'sine', 82.5, 0.1);
      osc(out.R, sr, 'sine', 82.9, 0.1);
      for (let i = 0; i < 3; i++) {
        const b = mono(0.6, sr);
        const f0 = 2400 + r() * 1500;
        osc(b, sr, 'sine', (t) => f0 * Math.exp(-t * 6) + 250, (t) => envAD(t, 0.003, 0.4) * 0.12);
        mixInto(out, b, (0.5 + i * 1.9 + r()) * sr, 1, r() * 1.6 - 0.8);
      }
      return normalize(makeLoop(out, sr, xf), 0.7);
    },
  },
  bird: {
    variants: 4, bus: 'amb', gain: 0.18, pitchVar: 0.08, gainVar: 3, minGap: 0.5, priority: 0,
    render(sr, r, v) {
      const x = mono(1, sr);
      const n = 2 + v;
      let t = 0;
      for (let i = 0; i < n; i++) {
        const f = 2600 + r() * 2000;
        const d = 0.04 + r() * 0.07;
        const seg = mono(d + 0.02, sr);
        fm(seg, sr, f, 0.5, (tt) => 1.5 * (1 - tt / d), (tt) => envAHR(tt, 0.005, d * 0.4, d * 0.5) * 0.4);
        osc(seg, sr, 'sine', (tt) => f * (1 + (v % 2 ? 0.4 : -0.3) * (tt / d)), (tt) => envAHR(tt, 0.005, d * 0.4, d * 0.5) * 0.4);
        mixInto(x, seg, t * sr);
        t += d + 0.03 + r() * 0.06;
      }
      onePole(x, sr, 5000);
      return fin(x, sr);
    },
  },
  creak: {
    half: true, variants: 3, bus: 'amb', gain: 0.3, pitchVar: 0.1, gainVar: 3, minGap: 1, priority: 0,
    render(sr, r, v) {
      const dur = 0.6 + v * 0.25;
      const x = mono(dur + 0.3, sr);
      // stick-slip: an impulse train whose rate wanders, through wooden-ice resonances
      let t = 0;
      while (t < dur) {
        const k = t / dur;
        const rate = 35 + 55 * Math.sin(Math.PI * k) + r() * 10;
        const i = Math.floor(t * sr);
        if (i < x.length) x[i] = (r() * 0.5 + 0.5) * Math.sin(Math.PI * k);
        t += 1 / rate;
      }
      const a = filter(x.slice(), sr, 'bp', 380 + v * 80, 9);
      const b = filter(x.slice(), sr, 'bp', 1150 + v * 150, 12);
      const out = mono(dur + 0.3, sr);
      mixInto(out, a, 0, 1);
      mixInto(out, b, 0, 0.5);
      return fin(out, sr);
    },
  },
  drip: {
    variants: 4, bus: 'amb', gain: 0.22, pitchVar: 0.12, gainVar: 3, minGap: 0.15, priority: 0,
    render(sr, r, v) {
      const x = mono(0.25, sr);
      const f = 900 + v * 180;
      osc(x, sr, 'sine', (t) => f * (1 + Math.min(1, t / 0.025) * 1.2), (t) => envAD(t, 0.001, 0.07) * 0.8);
      struck(x, sr, 3000 + r() * 1000, [[1, 0.2, 0.01]], 0, 1, 0.0005);
      return fin(x, sr);
    },
  },

  /* ---- UI ---- */
  'ui-hover': {
    variants: 3, bus: 'ui', gain: 0.14, pitchVar: 0.03, minGap: 0.04, maxInst: 2, priority: 0,
    render(sr, r, v) {
      const x = mono(0.1, sr);
      struck(x, sr, 2300 + v * 160, [[1, 1, 0.03], [2.4, 0.3, 0.015]], 0, 1, 0.001);
      return fin(x, sr);
    },
  },
  'ui-click': {
    variants: 2, bus: 'ui', gain: 0.32, pitchVar: 0.02, minGap: 0.03, priority: 1,
    render(sr, r, v) {
      const x = mono(0.35, sr);
      tone(x, sr, 'sine', 900, 600, 0, 0.03, 0.6, 0.001);
      bell(x, sr, midiHz(88 + v * 3), 0.012, 0.3, 0.2);
      return fin(x, sr);
    },
  },
  'ui-toggle': {
    variants: 2, bus: 'ui', gain: 0.3, minGap: 0.05, priority: 1,
    render(sr, r, v) {
      const x = mono(0.35, sr);
      const [a, b] = v ? [84, 91] : [91, 84];
      struck(x, sr, midiHz(a), MARIMBA, 0, 0.5);
      struck(x, sr, midiHz(b), MARIMBA, 0.06, 0.5);
      return fin(x, sr);
    },
  },
  'ui-ready': {
    variants: 1, bus: 'ui', gain: 0.4, priority: 2,
    render(sr) {
      const x = mono(1, sr);
      bell(x, sr, midiHz(84), 0, 0.4, 0.6);
      bell(x, sr, midiHz(91), 0.08, 0.4, 0.7);
      bell(x, sr, midiHz(96), 0.16, 0.3, 0.8);
      struck(x, sr, midiHz(72), MARIMBA, 0, 0.4);
      return fin(withRoom(x, sr, 0.15, 0.5, 0.4, 0.5), sr);
    },
  },
  'ui-unready': {
    variants: 1, bus: 'ui', gain: 0.3, priority: 1,
    render(sr) {
      const x = mono(0.7, sr);
      struck(x, sr, midiHz(84), MARIMBA, 0, 0.5);
      struck(x, sr, midiHz(79), MARIMBA, 0.08, 0.5);
      return fin(x, sr);
    },
  },
  'ui-start': {
    variants: 1, bus: 'ui', gain: 0.45, priority: 3,
    render(sr, r) {
      const out = st(sr, 1.6);
      const w = mono(1, sr);
      burst(w, sr, r, 0, 0.5, 'bp', 400, 3200, 1.3, 0.6, 0.15, 'pink');
      mixInto(out, w, 0);
      [72, 76, 79, 84, 88, 91].forEach((m, i) => { const b = mono(1, sr); bell(b, sr, midiHz(m + 12), 0, 0.22, 0.6); mixInto(out, b, (0.05 + i * 0.05) * sr, 1, -0.6 + i * 0.24); });
      return fin(withRoom(out, sr, 0.2, 0.6, 0.4, 0.7), sr);
    },
  },
  'ui-join': {
    variants: 1, bus: 'ui', gain: 0.35, priority: 1,
    render(sr) {
      const x = mono(0.6, sr);
      tone(x, sr, 'sine', 300, 900, 0, 0.04, 0.5, 0.002);
      bell(x, sr, midiHz(91), 0.04, 0.3, 0.4);
      return fin(x, sr);
    },
  },
  ...EMOTE_SOUNDS, // the emote picker's ting, gulp, burp and pop (emoteSounds.ts)
} satisfies Record<string, SoundDef>;

export type SoundId = keyof typeof SOUNDS;
export const SOUND_IDS = Object.keys(SOUNDS) as SoundId[];

/** Look up a sound or a music instrument. */
export function soundDef(id: string): SoundDef | undefined {
  return (SOUNDS as Record<string, SoundDef>)[id] ?? (INSTRUMENTS as Record<string, SoundDef>)[id];
}

/** The rate a sound is baked at, from the base bake rate. */
export function bakeRateFor(id: string, base: number): number {
  return soundDef(id)?.half ? Math.round(base / 2) : base;
}

/** Render one variant: deterministic for (id, variant, sr). */
export function renderSound(id: string, v: number, sr: number): Rendered {
  const def = soundDef(id);
  if (!def) throw new Error(`unknown sound ${id}`);
  return def.render(sr, rng(hashStr(id) + v * 7919), v);
}

/* ---------------- music instruments (sampler roots) ---------------- */

function inst(root: number, render: (sr: number, r: () => number, f: number) => Mono, variants = 1, gain = 1): SoundDef {
  return { variants, bus: 'music', gain, root, render: (sr, r) => normalize(trim(render(sr, r, midiHz(root)), sr), 0.9) };
}

export const INSTRUMENTS = {
  'm-bell-72': inst(72, (sr, r, f) => { const x = mono(1.8, sr); struck(x, sr, f, GLOCK.map(([a, b, c]) => [a, b, c * 1.2] as const), 0, 1, 0.0015); struck(x, sr, f * 4.1, [[1, 0.08, 0.01]], 0, 1, 0.0005); return x; }),
  'm-bell-84': inst(84, (sr, r, f) => { const x = mono(1.5, sr); struck(x, sr, f, GLOCK, 0, 1, 0.0015); return x; }),
  'm-bell-96': inst(96, (sr, r, f) => { const x = mono(1, sr); struck(x, sr, f, GLOCK.map(([a, b, c]) => [a, b, c * 0.7] as const), 0, 1, 0.0015); return x; }),
  'm-pluck-60': inst(60, (sr, r, f) => { const x = mono(1, sr); struck(x, sr, f, MARIMBA, 0, 1, 0.003); return x; }),
  'm-pluck-72': inst(72, (sr, r, f) => { const x = mono(0.8, sr); struck(x, sr, f, MARIMBA.map(([a, b, c]) => [a, b, c * 0.8] as const), 0, 1, 0.003); return x; }),
  'm-bass-36': inst(36, (sr, r, f) => {
    const x = mono(1.4, sr);
    osc(x, sr, 'sine', f, (t) => envAD(t, 0.008, 1.1));
    osc(x, sr, 'tri', f * 2, (t) => envAD(t, 0.008, 0.4) * 0.22);
    return saturate(x, 1.4);
  }),
  'm-bass-48': inst(48, (sr, r, f) => {
    const x = mono(1.2, sr);
    osc(x, sr, 'sine', f, (t) => envAD(t, 0.008, 0.9));
    osc(x, sr, 'tri', f * 2, (t) => envAD(t, 0.008, 0.3) * 0.2);
    return saturate(x, 1.4);
  }),
  'm-pad-60': inst(60, (sr, r, f) => {
    const x = mono(2.6, sr);
    for (const d of [-0.006, 0, 0.0055]) osc(x, sr, 'tri', f * (1 + d), (t) => envAHR(t, 0.25, 1.1, 1.1) * 0.33, 0, r());
    osc(x, sr, 'sine', f * 2, (t) => envAHR(t, 0.3, 1, 1) * 0.12);
    return filter(x, sr, 'lp', 1800);
  }),
  'm-brass-60': inst(60, (sr, r, f) => {
    const x = mono(1, sr);
    for (const d of [-0.004, 0.004]) osc(x, sr, 'saw', f * (1 + d), (t) => envAHR(t, 0.015, 0.3, 0.25) * 0.4);
    return filter(x, sr, 'lp', (t) => 800 + 2200 * Math.exp(-t * 5), 1);
  }),
  'm-brass-72': inst(72, (sr, r, f) => {
    const x = mono(0.9, sr);
    for (const d of [-0.004, 0.004]) osc(x, sr, 'saw', f * (1 + d), (t) => envAHR(t, 0.015, 0.28, 0.25) * 0.4);
    return filter(x, sr, 'lp', (t) => 1200 + 2800 * Math.exp(-t * 5), 1);
  }),
  'm-kick': inst(36, (sr) => { const x = mono(0.35, sr); osc(x, sr, 'sine', (t) => 48 + 110 * Math.exp(-t * 30), (t) => envAD(t, 0.002, 0.28)); return saturate(x, 1.5); }),
  'm-clap': inst(60, (sr, r) => {
    const x = mono(0.3, sr);
    for (let i = 0; i < 3; i++) burst(x, sr, r, i * 0.011, 0.012, 'bp', 1300, 1200, 1.4, 0.7, 0.001);
    burst(x, sr, r, 0.033, 0.12, 'bp', 1200, 1000, 1, 0.5, 0.002);
    return x;
  }, 2),
  'm-hat': inst(60, (sr, r) => { const x = mono(0.08, sr); burst(x, sr, r, 0, 0.035, 'hp', 7500, 7000, 0.7, 1, 0.001); return x; }, 3),
  'm-shaker': inst(60, (sr, r) => { const x = mono(0.2, sr); jingle(x, sr, r, 0, 0.6, 5); return x; }, 3),
} satisfies Record<string, SoundDef>;

export type InstrumentId = keyof typeof INSTRUMENTS;
export const INSTRUMENT_IDS = Object.keys(INSTRUMENTS) as InstrumentId[];

/** Stereo or mono? (for buffer channel counts). */
export function channelsOf(x: Rendered): number { return isStereo(x) ? 2 : 1; }
