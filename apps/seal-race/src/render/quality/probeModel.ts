/**
 * Auto quality, step 2: what the lobby probe's numbers mean.
 *
 * The probe draws the warm race copy's scene pass at two sizes (1920x1080 and 480x270: a wide spread,
 * so the per-pixel slope stands out of the timing noise; the design's 1280x720 / 640x360 pair was too
 * close) and fits `t = a + b * MP`.
 *
 * Calibrated model (PROBE_TABLE_VERSION 3): the probe's time at the big size, against the calibration
 * Mac's own probe of the same tier on the same track, is this GPU's SLOWNESS `s` (1 = the M2 Pro the
 * game was tuned on, 2 = half as fast). Each tier's race frame was measured on that Mac too (GPU
 * synchronised, two render scales: `a + b * MP`), so
 *
 *   pred(T) = s * (a_T + b_T * MP(T) * PREDICT_SCALE^2) + c
 *
 * at the render scale the runtime controller settles at without anyone noticing (PREDICT_SCALE, its
 * first rungs). a_T and b_T are the mean of the two tracks, so the cached verdict does not depend on
 * which track the lobby happened to probe. `c` is the main thread's work outside the render (sim, layers), scaled by a CPU
 * probe (300 sim ticks). A tier fits when pred <= FIT_SHARE of the frame budget. The per-track numbers
 * come from a calibration run on the reference machine; bump PROBE_TABLE_VERSION when they change and every player
 * re-probes.
 *
 * Pure (imports only the tier table), so the unit tests run it directly.
 */
import { PROFILES } from '../look/profile.ts';
import type { QualityTier } from '../look/profile.ts';

export const PROBE_TABLE_VERSION = 3;

/** The probe's two render sizes. */
export const PROBE_SIZES: readonly { w: number; h: number }[] = [{ w: 1920, h: 1080 }, { w: 480, h: 270 }];

/** The probe's big size in megapixels. */
export const PROBE_BIG_MP = (PROBE_SIZES[0]!.w * PROBE_SIZES[0]!.h) / 1e6;

export type ProbeTrack = 'glacier-run' | 'ice-canyon';

export interface TierRef {
  /** The calibration Mac's probe of this tier at the big size (ms). */
  probe: number;
  /** Its race frame, GPU-synchronised: fixed ms and ms per megapixel. */
  a: number;
  b: number;
}

/**
 * Frame columns (a, b): measured on a reference machine (Apple M2 Pro, Chromium/Metal,
 * 1440x900 CSS at DPR 2, load average under 4, two sessions per cell).
 * Probe column (table 3): measured again on the production build with the new Glacier models.
 * The column predates them and read the reference machine 1.4-2.8x slower than itself (every device
 * looked that much slower). Five fresh sessions per cell, interleaved; each session's value is the
 * low-quartile time at the big size (3 draws per sample after 6 warm frames); the column is the MEDIAN of
 * the five. Sessions start only under a load average of 6 and are repeated when it rose past it during the
 * session.
 * Real frames at full scale with vsync, for reference: Glacier LOW/MEDIUM/HIGH 60 fps with no
 * missed frames, ULTRA 29-42 fps; Ice Canyon LOW/MEDIUM 60 fps, HIGH 40-53 fps (25-68 % missed at full
 * scale, smooth at the controller's 0.8-0.9 scale), ULTRA 21-23 fps.
 */
export const TIER_REF: Readonly<Record<ProbeTrack, Readonly<Record<QualityTier, TierRef>>>> = {
  'glacier-run': {
    low: { probe: 5.03, a: 3.7, b: 1.67 },
    medium: { probe: 4.43, a: 6.3, b: 0.81 },
    high: { probe: 7.4, a: 6.25, b: 1.8 },
    ultra: { probe: 21.6, a: 9.4, b: 4.4 },
  },
  'ice-canyon': {
    low: { probe: 4.63, a: 5.7, b: 0.8 },
    medium: { probe: 8.53, a: 5.9, b: 1.04 },
    high: { probe: 24.9, a: 4.9, b: 3.2 },
    ultra: { probe: 50.99, a: 4.25, b: 5.5 },
  },
};

/** The calibration screen's render megapixels per tier (1440x900 CSS at DPR 2). */
const REF_MP: Readonly<Record<QualityTier, number>> = { low: 0.936, medium: 2.025, high: 2.916, ultra: 5.184 };

/**
 * How much heavier tier `to`'s race frame is than tier `from`'s on the calibration screen: the larger of
 * the two tracks (Auto's measured-headroom promotion scales a race's real frame time by it).
 */
export function tierCostRatio(from: QualityTier, to: QualityTier): number {
  let r = 0;
  for (const tr of ['glacier-run', 'ice-canyon'] as const) {
    const f = TIER_REF[tr][from], t = TIER_REF[tr][to];
    r = Math.max(r, (t.a + t.b * REF_MP[to]) / (f.a + f.b * REF_MP[from]));
  }
  return r;
}

/** Predictions assume the render scale the controller reaches within its first rungs. */
export const PREDICT_SCALE = 0.85;

/** Main-thread ms per race frame outside the render (sim, layers) on the calibration Mac, and its CPU probe (ms for 300 sim ticks). */
export const MAIN_THREAD_MS = 1.5;
export const CPU_PROBE_REF_MS = 10;

/** Headroom: a tier fits when its prediction is within this share of the frame budget. */
export const FIT_SHARE = 0.9;
/** ULTRA needs this much more headroom, and is only ever reached by promotion. */
export const ULTRA_SHARE = 0.6;
/** Any small-size sample above this (ms) ends the probe at LOW. */
export const ABORT_MS = 50;

const trackOf = (t: string | undefined): ProbeTrack => (t === 'ice-canyon' ? 'ice-canyon' : 'glacier-run');

/**
 * Ballast share for the probe (?gpuballast, tests): K ms per MP in the race frame makes this GPU
 * (1 + K * MP / frame) times slower; the probe burns enough that its own time grows by the same factor.
 */
export function ballastShare(probeTier: QualityTier, track?: string): number {
  const r = TIER_REF[trackOf(track)][probeTier];
  const frame = r.a + r.b * REF_MP[probeTier];
  return (r.probe * REF_MP[probeTier]) / (frame * PROBE_BIG_MP);
}

export interface ProbeSample {
  mp: number;
  ms: number;
}

export interface ProbeFit {
  /** Fixed cost, ms. */
  a: number;
  /** Per megapixel, ms. */
  b: number;
}

/** The 25th percentile: timing noise (other work on the GPU, the OS) only ever adds time, so a low percentile is the steadier estimate. */
const lowQuartile = (v: number[]): number => {
  const s = v.slice().sort((x, y) => x - y);
  return s.length ? s[Math.floor((s.length - 1) / 4)]! : 0;
};


/** Fit t = a + b * MP from samples at (at least) two sizes: the low quartile per size, then the line through them. */
export function fitProbe(samples: readonly ProbeSample[]): ProbeFit {
  const bySize = new Map<number, number[]>();
  for (const s of samples) {
    const k = Math.round(s.mp * 1000);
    const list = bySize.get(k);
    if (list) list.push(s.ms);
    else bySize.set(k, [s.ms]);
  }
  const pts = [...bySize.entries()].map(([k, v]) => ({ mp: k / 1000, ms: lowQuartile(v) })).sort((x, y) => x.mp - y.mp);
  if (pts.length === 0) return { a: 0, b: 0 };
  if (pts.length === 1) return { a: 0, b: pts[0]!.ms / Math.max(1e-3, pts[0]!.mp) };
  const lo = pts[0]!, hi = pts[pts.length - 1]!;
  let b = (hi.ms - lo.ms) / Math.max(1e-3, hi.mp - lo.mp);
  if (b < 0) b = 0;
  let a = lo.ms - b * lo.mp;
  // noise can push the intercept below zero: then all of it is per pixel
  if (a < 0) { a = 0; b = hi.ms / hi.mp; }
  return { a, b };
}

/** Render megapixels of a tier at full scale for a CSS size and devicePixelRatio. */
export function tierMp(tier: QualityTier, cssW: number, cssH: number, devicePixelRatio: number): number {
  const p = PROFILES[tier];
  const base = Math.min(devicePixelRatio || 1, 2);
  const dpr = Math.min(p.dprMax, Math.max(Math.min(p.dprFloor, base), base * p.dprScale));
  return (cssW * dpr * cssH * dpr) / 1e6;
}

/** Main-thread ms per frame, from the CPU probe. */
export function mainThreadMs(cpuProbeMs: number | null): number {
  if (!cpuProbeMs || !(cpuProbeMs > 0)) return MAIN_THREAD_MS;
  return MAIN_THREAD_MS * Math.max(1, cpuProbeMs / CPU_PROBE_REF_MS);
}

/** This GPU's slowness against the calibration Mac (1 = same, 2 = half as fast), from a probe of tier P. */
export function slowness(fit: ProbeFit, probeTier: QualityTier, track?: string): number {
  const ref = TIER_REF[trackOf(track)][probeTier].probe;
  return Math.max(0.2, (fit.a + fit.b * PROBE_BIG_MP) / ref);
}

/** Predicted race-frame ms of tier T (at PREDICT_SCALE) from a probe of tier P. */
export function predictTier(fit: ProbeFit, probeTier: QualityTier, t: QualityTier, mp: number, cpuMs: number, track?: string): number {
  // the verdict is for the device, not for one track: the slowness comes from the probed track, the
  // frame cost is the mean of both tracks (the runtime controller absorbs the heavier one)
  const g = TIER_REF['glacier-run'][t], c = TIER_REF['ice-canyon'][t];
  const a = (g.a + c.a) / 2, b = (g.b + c.b) / 2;
  return slowness(fit, probeTier, track) * (a + b * mp * PREDICT_SCALE * PREDICT_SCALE) + cpuMs;
}

export interface ProbeVerdict {
  tier: QualityTier;
  /** ms per tier. */
  pred: Record<QualityTier, number>;
  budgetMs: number;
  /** ULTRA would fit (promotion may offer it). */
  ultraFits: boolean;
  /** The probe's 720p scene pass, ms x 10 (telemetry bucket). */
  probe10: number;
  /** Slowness against the calibration Mac. */
  slowness: number;
}

/**
 * The highest tier up to HIGH whose prediction fits FIT_SHARE of the budget (1000 / min(60, refresh),
 * or 1000 / 30 with the frame cap). LOW when nothing fits.
 */
export function pickTier(
  fit: ProbeFit, probeTier: QualityTier, screen: { cssW: number; cssH: number; dpr: number }, refreshHz: number, cap: 0 | 30, cpuProbeMs: number | null,
  track?: string,
): ProbeVerdict {
  const target = cap === 30 ? 30 : Math.min(60, refreshHz > 0 ? refreshHz : 60);
  const budgetMs = 1000 / target;
  const cpu = mainThreadMs(cpuProbeMs);
  const pred = {} as Record<QualityTier, number>;
  for (const t of ['low', 'medium', 'high', 'ultra'] as const) pred[t] = predictTier(fit, probeTier, t, tierMp(t, screen.cssW, screen.cssH, screen.dpr), cpu, track);
  let tier: QualityTier = 'low';
  for (const t of ['medium', 'high'] as const) if (pred[t] <= FIT_SHARE * budgetMs) tier = t;
  return {
    tier, pred, budgetMs, ultraFits: tier === 'high' && pred.ultra <= ULTRA_SHARE * budgetMs,
    probe10: Math.round((fit.a + fit.b * 0.92) * 10),
    slowness: +slowness(fit, probeTier, track).toFixed(2),
  };
}
