/**
 * The emotes' sounds, recipes like sounds.ts (pure DSP, baked with the rest):
 *   emote-ting  a bright little coin ting (Coin Flip: the toss, and again as it lands on the nose)
 *   emote-gulp  a soft cartoon gulp (Fish Snack, 0.8 s)
 *   emote-burp  a small, cute burp (Fish Snack, 1.7 s, with the pop)
 *   emote-pop   the burp bubble popping (Fish Snack, 1.7 s)
 * Pitched in the music's key family (A / C), short, on the sfx bus.
 */
import { applyEnv, envAD, envAHR, filter, midiHz, mixInto, mono, normalize, osc, struck, trim, white } from './dsp.ts';
import type { Mono } from './dsp.ts';
import type { SoundDef } from './sounds.ts';

const fin = (x: Mono, sr: number, to = 0.9): Mono => normalize(trim(x, sr), to);
const COIN: readonly (readonly [number, number, number])[] = [[1, 1, 0.5], [2.4, 0.45, 0.28], [4.1, 0.22, 0.16], [6.6, 0.08, 0.08]];

export const EMOTE_SOUNDS = {
  'emote-ting': {
    variants: 2, bus: 'sfx', gain: 0.38, pitchVar: 0.02, minGap: 0.05, maxInst: 3, priority: 2,
    render(sr, r, v) {
      const x = mono(0.8, sr);
      // a thumb flick, then the ring of a small gold coin (two close partial sets beat a little)
      const click = white(Math.ceil(0.012 * sr), r);
      filter(click, sr, 'hp', 3000);
      applyEnv(click, sr, (t) => envAD(t, 0.0005, 0.01) * 0.5);
      mixInto(x, click, 0);
      const f = midiHz(v ? 93 : 96);
      struck(x, sr, f, COIN, 0.004, 0.6);
      struck(x, sr, f * 1.006, COIN, 0.004, 0.35);
      return fin(x, sr);
    },
  },
  'emote-gulp': {
    variants: 2, bus: 'sfx', gain: 0.5, pitchVar: 0.05, minGap: 0.1, priority: 2,
    render(sr, r, v) {
      const x = mono(0.45, sr);
      // a throat "glk": a falling sine through a vowel, then a small low bloop
      const g = mono(0.3, sr);
      osc(g, sr, 'tri', (t) => (420 + v * 30) * Math.pow(0.42, Math.min(1, t / 0.11)), (t) => envAHR(t, 0.006, 0.05, 0.07) * 0.8);
      filter(g, sr, 'bp', 700, 1.4);
      mixInto(x, g, 0, 1.6);
      osc(x, sr, 'sine', (t) => 150 * Math.pow(1.6, Math.min(1, t / 0.08)), (t) => envAD(t, 0.004, 0.09) * 0.7, 0.12);
      const wet = white(Math.ceil(0.05 * sr), r);
      filter(wet, sr, 'bp', 1200, 2);
      applyEnv(wet, sr, (t) => envAD(t, 0.002, 0.04) * 0.15);
      mixInto(x, wet, 0.12 * sr);
      return fin(x, sr);
    },
  },
  'emote-burp': {
    variants: 2, bus: 'sfx', gain: 0.42, pitchVar: 0.06, minGap: 0.2, priority: 2,
    render(sr, r, v) {
      const dur = 0.34;
      const n = Math.ceil((dur + 0.05) * sr);
      // a tiny voice: a buzzy pulse with a wobble, through two "uh" formants, rising at the end (cute, not gross)
      const src = new Float32Array(n);
      const f0 = 190 + v * 25;
      osc(src, sr, 'pulse25', (t) => f0 * (1 + 0.09 * Math.sin(2 * Math.PI * 23 * t)) * (t > dur * 0.6 ? 1 + (t - dur * 0.6) * 1.6 : 1), (t) => envAHR(t, 0.012, dur * 0.55, dur * 0.4));
      const a = filter(src.slice(), sr, 'bp', 620, 4);
      const b = filter(src.slice(), sr, 'bp', 1150, 5);
      const x = mono(dur + 0.08, sr);
      for (let i = 0; i < n && i < x.length; i++) x[i] = a[i]! * 0.9 + b[i]! * 0.5;
      const air = white(n, r);
      filter(air, sr, 'bp', 900, 1.2);
      applyEnv(air, sr, (t) => envAHR(t, 0.01, dur * 0.4, dur * 0.4) * 0.05);
      mixInto(x, air, 0);
      return fin(x, sr, 0.85);
    },
  },
  'emote-pop': {
    variants: 2, bus: 'sfx', gain: 0.42, pitchVar: 0.05, minGap: 0.08, priority: 2,
    render(sr, r, v) {
      const x = mono(0.25, sr);
      // a bubble: a quick upward chirp and a wet click
      osc(x, sr, 'sine', (t) => (520 + v * 60) * Math.pow(3.2, Math.min(1, t / 0.035)), (t) => envAD(t, 0.001, 0.05) * 0.9);
      const c = white(Math.ceil(0.01 * sr), r);
      filter(c, sr, 'bp', 2400, 1.5);
      applyEnv(c, sr, (t) => envAD(t, 0.0005, 0.008) * 0.4);
      mixInto(x, c, 0);
      struck(x, sr, midiHz(88), [[1, 1, 0.12], [2.7, 0.3, 0.05]], 0.02, 0.15);
      return fin(x, sr);
    },
  },
} satisfies Record<string, SoundDef>;
