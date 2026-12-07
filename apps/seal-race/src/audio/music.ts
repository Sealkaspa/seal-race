/**
 * Generative music: a small step sequencer that writes notes for the sampler
 * (the INSTRUMENTS renders in sounds.ts). Pure TypeScript: the game runs it
 * against the AudioContext clock (lookahead scheduling, engine.ts), and the
 * preview script runs the same code offline.
 *
 * Songs:
 *  - lobby: cozy, swung, 94 bpm, F major. Marimba oom-pah, glockenspiel tune,
 *    sleigh-bell shaker, a soft pad.
 *  - race: upbeat, 136 bpm, D major. Layers come in with `intensity` (0..3);
 *    `lift` is the final sprint: up a whole step, a touch faster, everything in.
 *  - podium: a two-bar jingle, then done.
 *
 * Catchy without wearing out: chords and grooves are fixed, the bell tune is
 * composed per 8-bar phrase in an a-a'-b-a'' shape from a seeded motif, and
 * the seed moves on every second pass, so the tune is familiar but not a loop.
 */
import { rng } from './dsp.ts';

export type SongId = 'lobby' | 'race' | 'podium';
export type Family = 'bell' | 'pluck' | 'bass' | 'pad' | 'brass' | 'kick' | 'clap' | 'hat' | 'shaker';

export interface NoteEv {
  fam: Family;
  midi: number;
  vel: number;
  pan: number;
  /** Start offset within the step, in steps (swing, humanising). */
  delay: number;
}

/** Sampler: which instrument render plays a family at a pitch, and at what rate. */
export function pickSample(fam: Family, midi: number, variant = 0): { id: string; rate: number } {
  const pitched = (roots: readonly number[], prefix: string) => {
    let best = roots[0]!;
    for (const r of roots) if (Math.abs(midi - r) < Math.abs(midi - best)) best = r;
    return { id: `${prefix}-${best}`, rate: Math.pow(2, (midi - best) / 12) };
  };
  switch (fam) {
    case 'bell': return pitched([72, 84, 96], 'm-bell');
    case 'pluck': return pitched([60, 72], 'm-pluck');
    case 'bass': return pitched([36, 48], 'm-bass');
    case 'pad': return pitched([60], 'm-pad');
    case 'brass': return pitched([60, 72], 'm-brass');
    case 'kick': return { id: 'm-kick', rate: 1 };
    case 'clap': return { id: 'm-clap', rate: 1 + variant * 0.01 };
    case 'hat': return { id: 'm-hat', rate: 1 };
    case 'shaker': return { id: 'm-shaker', rate: 1 };
  }
}

/* ---- harmony (written in C, transposed by the song key) ---- */

type Chord = readonly number[]; // pitch classes relative to C, root first
const C: Chord = [0, 4, 7], Am: Chord = [9, 0, 4], F: Chord = [5, 9, 0], G: Chord = [7, 11, 2];
const Dm: Chord = [2, 5, 9], Em: Chord = [4, 7, 11], G7: Chord = [7, 11, 2, 5], Fmaj7: Chord = [5, 9, 0, 4];

const SONG = {
  lobby: { bpm: 94, swing: 0.62, key: 5, a: [C, Am, F, G, C, Am, Dm, G7], b: [F, G, Em, Am, Dm, G, C, C] },
  race: { bpm: 136, swing: 0.5, key: 2, a: [Am, F, C, G, Am, F, C, G], b: [Fmaj7, G, Em, Am, F, G, C, G7] },
  podium: { bpm: 120, swing: 0.5, key: 0, a: [C, C], b: [C, C] },
} as const;

const SCALE = [0, 2, 4, 5, 7, 9, 11];
const PENTA = [0, 2, 4, 7, 9];

/** Nearest pitch (>= lo..hi) whose pitch class is in `pcs`. */
function nearest(target: number, pcs: readonly number[], lo: number, hi: number): number {
  let best = target, bd = 99;
  for (let m = lo; m <= hi; m++) {
    if (!pcs.includes(((m % 12) + 12) % 12)) continue;
    const d = Math.abs(m - target);
    if (d < bd) { bd = d; best = m; }
  }
  return best;
}

/** Step along the scale by `deg` scale steps from `m`. */
function scaleStep(m: number, deg: number, key: number): number {
  let x = m;
  const dir = Math.sign(deg);
  for (let k = 0; k < Math.abs(deg); k++) {
    do { x += dir; } while (!SCALE.includes((((x - key) % 12) + 12) % 12));
  }
  return x;
}

/** 2-bar rhythms (16th steps, 0..31): onset and length in steps. */
const RHYTHMS_RACE: readonly (readonly (readonly [number, number])[])[] = [
  [[0, 3], [4, 2], [6, 2], [8, 4], [12, 4], [16, 3], [20, 2], [22, 2], [24, 8]],
  [[0, 3], [3, 3], [6, 2], [8, 2], [10, 2], [12, 4], [16, 3], [19, 3], [22, 2], [24, 8]],
  [[0, 2], [2, 2], [4, 4], [8, 4], [12, 2], [14, 2], [16, 8], [24, 8]],
  [[0, 6], [6, 2], [8, 4], [12, 2], [14, 2], [16, 2], [18, 2], [20, 4], [24, 8]],
];
const RHYTHMS_LOBBY: readonly (readonly (readonly [number, number])[])[] = [
  [[0, 6], [6, 2], [8, 8], [16, 6], [22, 2], [24, 8]],
  [[0, 4], [4, 4], [8, 4], [12, 4], [16, 8], [24, 8]],
  [[0, 2], [2, 4], [6, 2], [8, 8], [16, 2], [18, 4], [22, 2], [24, 8]],
];

interface MelNote { step: number; midi: number; len: number; vel: number }

export class Composer {
  intensity = 1;
  lift = false;
  /** Reduce layers (LOW tier). */
  lite = false;
  private readonly def: (typeof SONG)[SongId];
  private phraseCache = new Map<number, Map<number, MelNote>>();
  private readonly seed: number;

  readonly song: SongId;
  constructor(song: SongId, seed = 1) {
    this.song = song;
    this.def = SONG[song];
    this.seed = seed >>> 0;
  }

  bpm(): number { return this.def.bpm * (this.lift ? 1.06 : 1); }
  stepSeconds(): number { return 60 / this.bpm() / 4; }
  key(): number { return this.def.key + (this.lift ? 2 : 0); }
  /** Total steps (podium only; others loop forever). */
  length(): number { return this.song === 'podium' ? 40 : Infinity; }

  /** The chord (pitch classes, keyed) at global step n. */
  chordAt(n: number): readonly number[] {
    const bar = Math.floor(n / 16) % 32;
    const part = bar < 8 ? this.def.a : bar < 16 ? this.def.a : bar < 24 ? this.def.b : this.def.a;
    const ch = part[bar % part.length]!;
    return ch.map((pc) => (pc + this.key()) % 12);
  }

  /** Melody of the 8-bar phrase starting at bar `p8 * 8`, made once. */
  private phrase(p8: number): Map<number, MelNote> {
    const ck = p8 * 2 + (this.lift ? 1 : 0);
    const hit = this.phraseCache.get(ck);
    if (hit) return hit;
    if (this.phraseCache.size > 4) this.phraseCache.delete(this.phraseCache.keys().next().value!);
    // the motif seed moves on every second pass through the 32-bar form
    const r = rng(this.seed * 31 + Math.floor(p8 / 8) * 977 + (p8 % 4 === 2 ? 5 : 0));
    const rhythms = this.song === 'lobby' ? RHYTHMS_LOBBY : RHYTHMS_RACE;
    const motifR = rhythms[Math.floor(r() * rhythms.length)]!;
    const contour: number[] = [];
    for (let i = 0; i < motifR.length; i++) {
      const u = r();
      contour.push(u < 0.3 ? 1 : u < 0.6 ? -1 : u < 0.75 ? 2 : u < 0.9 ? -2 : (r() < 0.5 ? 3 : -3));
    }
    const altR = rhythms[Math.floor(r() * rhythms.length)]!;
    const out = new Map<number, MelNote>();
    const lo = this.song === 'lobby' ? 72 : 74, hi = this.song === 'lobby' ? 88 : 91;
    let prev = 79;
    const key = this.key();
    const play = (rhythm: typeof motifR, cont: readonly number[], bar0: number, cadence: boolean) => {
      rhythm.forEach(([s, len], i) => {
        const step = (p8 * 8 + bar0) * 16 + s;
        const chord = this.chordAt(step);
        let m = i === 0 ? nearest(prev, chord, lo, hi) : scaleStep(prev, cont[i % cont.length]!, key);
        if (m > hi) m = scaleStep(m, -3, key);
        if (m < lo) m = scaleStep(m, 3, key);
        // strong beats land on chord tones, the rest on the pentatonic
        if (s % 8 === 0) m = nearest(m, chord, lo, hi);
        else m = nearest(m, PENTA.map((pc) => (pc + this.key()) % 12), lo, hi);
        if (cadence && i === rhythm.length - 1) m = nearest(m, [chord[0]!], lo, hi);
        prev = m;
        out.set(step, { step, midi: m, len, vel: s % 8 === 0 ? 0.9 : s % 4 === 0 ? 0.75 : 0.6 });
      });
    };
    const varied = contour.map((c, i) => (i >= contour.length - 3 ? -c : c));
    play(motifR, contour, 0, false);
    play(motifR, varied, 2, false);
    play(altR, contour.map((c) => -c), 4, false);
    play(motifR, contour, 6, true);
    this.phraseCache.set(ck, out);
    return out;
  }

  /**
   * Notes that start on global step `n`. Writes into `out` (reused objects)
   * and returns how many.
   */
  step(n: number, out: NoteEv[]): number {
    let k = 0;
    const push = (fam: Family, midi: number, vel: number, pan = 0, delay = 0) => {
      let e = out[k];
      if (!e) { e = { fam, midi, vel, pan, delay }; out[k] = e; }
      else { e.fam = fam; e.midi = midi; e.vel = vel; e.pan = pan; e.delay = delay; }
      k++;
    };
    if (n >= this.length()) return 0;
    const s = n % 16;
    const bar = Math.floor(n / 16);
    const chord = this.chordAt(n);
    const root = chord[0]!;
    const swingDelay = (this.def.swing - 0.5) * 4;
    const sw = s % 4 === 2 ? swingDelay : 0;
    const hum = ((n * 2654435761) >>> 0) / 4294967296; // stable per step

    if (this.song === 'podium') {
      const seq: readonly (readonly [number, number, number])[] = [[0, 67, 0.8], [3, 72, 0.8], [6, 76, 0.85], [9, 79, 0.9], [12, 84, 1]];
      for (const [st, m, v] of seq) if (n === st) { push('bell', m + 12, v, (st / 12) - 0.5); push('brass', m - 12, v * 0.5); }
      if (n === 16) { for (const m of [60, 64, 67, 72]) push('brass', m, 0.45, (m - 66) / 8); push('bass', 36, 0.8); push('pad', 60, 0.4); push('pad', 64, 0.35); push('pad', 67, 0.35); push('kick', 36, 0.6); }
      if (n >= 16 && n < 36 && n % 2 === 0) push('bell', 84 + [0, 4, 7, 12, 16, 12, 7, 4][(n / 2) % 8]!, 0.35 - (n - 16) * 0.01, Math.sin(n) * 0.6);
      if (n >= 16 && n < 32 && n % 4 === 2) push('shaker', 60, 0.4);
      return k;
    }

    if (this.song === 'lobby') {
      const bassM = 36 + ((root - 0 + 12) % 12);
      if (s === 0) push('bass', bassM, 0.7);
      if (s === 8) push('bass', bassM + 7 > 47 ? bassM - 5 : bassM + 7, 0.55);
      if (s === 4 || s === 12) chord.slice(0, 3).forEach((pc, i) => push('pluck', nearest(64 + i * 3, [pc], 60, 76), 0.32, (i - 1) * 0.35, sw));
      if (s === 14 && hum < 0.4) push('pluck', nearest(76, chord, 72, 84), 0.25, 0.4, swingDelay);
      if (s % 4 === 2) push('shaker', 60, 0.18 + hum * 0.08, 0.35, sw);
      if (s === 0 && !this.lite) chord.slice(0, 3).forEach((pc, i) => push('pad', nearest(57 + i * 4, [pc], 54, 66), 0.16, (i - 1) * 0.5));
      if (bar % 32 >= 2) {
        const mel = this.phrase(Math.floor(bar / 8)).get(n);
        if (mel) push('bell', mel.midi, mel.vel * 0.42, 0.15, sw);
      }
      return k;
    }

    // race
    const I = this.lift ? 3 : Math.max(0, Math.min(3, this.intensity));
    const phraseEnd = bar % 8 === 7;
    const bassM = 36 + (root % 12 > 6 ? (root % 12) - 12 : root % 12);
    // bouncy bass (3-3-2 feel)
    if (s === 0 || s === 6 || s === 8 || s === 14) push('bass', s === 14 ? bassM + 7 : bassM, s === 0 ? 0.8 : 0.6);
    if (s === 3 || s === 11) push('bass', bassM + 12, 0.35);
    // drums
    if (s === 0 || s === 8 || (I >= 2 && (s === 4 || s === 12))) push('kick', 36, s === 0 ? 0.85 : 0.7);
    if (I >= 1 && (s === 4 || s === 12)) push('clap', 60, 0.5);
    if (I >= 1 && phraseEnd && s >= 12) push('clap', 60, 0.25 + (s - 12) * 0.08);
    if (s % 4 === 2) push('shaker', 60, 0.3 + hum * 0.1, 0.3);
    if (I >= 2 && !this.lite) push('hat', 60, s % 4 === 0 ? 0.32 : 0.15 + hum * 0.08, -0.3);
    // marimba arpeggio: up-down over the chord, 8ths (16ths in the lift)
    if (I >= 1 && (s % 2 === 0 || (I >= 3 && !this.lite))) {
      const tones = [chord[0]!, chord[1]!, chord[2]!, chord[0]! + 12];
      const idx = [0, 1, 2, 3, 2, 1, 2, 3][(I >= 3 ? s : s / 2) % 8]!;
      push('pluck', nearest(62 + tones[idx]! % 12 + (tones[idx]! >= 12 ? 12 : 0), [tones[idx]! % 12], 60, 79), 0.28 + (s % 4 === 0 ? 0.08 : 0), (idx - 1.5) * 0.3);
    }
    // the tune
    if (I >= 1 && bar % 32 >= 2) {
      const mel = this.phrase(Math.floor(bar / 8)).get(n);
      if (mel) {
        push('bell', mel.midi, mel.vel * 0.45, 0.1);
        if (I >= 3 && !this.lite) push('bell', mel.midi + 12, mel.vel * 0.18, -0.25);
      }
    }
    // counter-line: long high chord tones every 2 beats
    if (I >= 2 && !this.lite && s % 8 === 0) push('bell', nearest(88, chord, 84, 96), 0.18, s === 0 ? -0.5 : 0.5);
    if (I >= 3 && !this.lite && s === 0) chord.slice(0, 3).forEach((pc, i) => push('pad', nearest(58 + i * 4, [pc], 54, 66), 0.18, (i - 1) * 0.6));
    return k;
  }

  /**
   * The DAG trail tick: the i-th block of a boost, pitched on the current
   * chord in a high register (an ascending arpeggio that wraps).
   */
  dagPitch(n: number, i: number, gold: boolean): number {
    const chord = this.chordAt(n);
    const tones = [chord[0]!, chord[1]!, chord[2]!];
    const oct = Math.floor(i / 3) % 2;
    return nearest(84 + oct * 5 + (gold ? 5 : 0), [tones[i % 3]!], 81, 101);
  }
}
