/**
 * The tunnel / cavern room: a synthetic stereo impulse response (decaying
 * noise, darker as it fades, with a few discrete wall reflections per ear).
 */
import { rng } from './dsp.ts';
import type { Stereo } from './dsp.ts';

export function caveImpulse(sr: number, seconds = 1.8): Stereo {
  const len = Math.floor(sr * seconds);
  const out = { L: new Float32Array(len), R: new Float32Array(len) };
  const r = rng(4242);
  [out.L, out.R].forEach((d, ch) => {
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      // a one-pole whose cutoff falls with time: the tail gets darker
      const k = Math.exp(-2 * Math.PI * (6000 * Math.exp(-t * 2.2) + 500) / sr);
      lp = (r() * 2 - 1) * (1 - k) + lp * k;
      d[i] = lp * Math.pow(1 - i / len, 2) * Math.exp(-t * 1.6) * 2.2;
    }
    for (const [ms, g] of [[19, 0.45], [37, 0.4], [71, 0.3], [113, 0.22], [167, 0.15]] as const) {
      const i = Math.floor(((ms + ch * 7) / 1000) * sr);
      if (i < len) d[i]! += g * (ch ? -1 : 1);
    }
  });
  return out;
}
