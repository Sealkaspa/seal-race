/**
 * Auto quality, step 1: a cheap first guess from the GPU's name and the
 * device, made before the lobby draws its first frame. It only ever CAPS: a weak or unknown machine
 * never starts on High; the lobby probe (probe.ts) may raise it.
 *
 * The renderer string never leaves the device: it is reduced to a 10-value family (also the telemetry
 * `gpu` class) and a local hash used only to notice a GPU change.
 *
 * Pure: no imports, so the unit tests run it directly.
 */

export type Tier = 'low' | 'medium' | 'high' | 'ultra';
export type GpuClass = 'software' | 'intel-old' | 'intel-xe' | 'amd-igpu' | 'amd-dgpu' | 'nvidia' | 'apple-m' | 'apple-gpu' | 'mobile' | 'unknown';

const RANK: Record<Tier, number> = { low: 0, medium: 1, high: 2, ultra: 3 };
const minTier = (a: Tier, b: Tier): Tier => (RANK[a] <= RANK[b] ? a : b);

/** Software rasterisers (Chrome's SwiftShader, Mesa llvmpipe/softpipe, Windows WARP / Basic Render). */
export function isSoftwareRenderer(r: string): boolean {
  return /swiftshader|llvmpipe|softpipe|basic render|microsoft basic|\bwarp\b|software rasterizer/i.test(r);
}

/** The coarse family of a renderer string (unmasked, sanitised by Firefox, or Safari's "Apple GPU"). */
export function gpuFamily(renderer: string): GpuClass {
  const r = renderer || '';
  if (!r.trim()) return 'unknown';
  if (isSoftwareRenderer(r)) return 'software';
  if (/mali|adreno|powervr|apple a\d|videocore|tegra/i.test(r)) return 'mobile';
  if (/apple m\d|apple m-series/i.test(r)) return 'apple-m';
  if (/^apple gpu$|\bapple gpu\b/i.test(r)) return 'apple-gpu';
  if (/nvidia|geforce|quadro|rtx|gtx|\btitan\b/i.test(r)) return 'nvidia';
  if (/intel/i.test(r)) {
    if (/\bxe\b|\barc\b|iris\(r\) xe|iris xe/i.test(r)) return 'intel-xe';
    return 'intel-old';
  }
  if (/amd|radeon|ati /i.test(r)) {
    // integrated: "AMD Radeon(TM) Graphics", Vega 3..11 iGPUs, 680M/780M/880M/890M, "Radeon R5/R7 Graphics" (APUs)
    if (/radeon\(tm\) graphics|radeon graphics|vega \d+\b|vega\d+\b|\b[6-9]80m\b|\b890m\b|\b8[46]0m\b|r[2-7] graphics|radeon\(tm\) [rv]\d/i.test(r)) return 'amd-igpu';
    return 'amd-dgpu';
  }
  return 'unknown';
}

/** Discrete GPUs strong enough to START on High (the probe still checks). Everything else starts lower. */
function strongDiscrete(r: string, fam: GpuClass): boolean {
  if (fam === 'nvidia') {
    // RTX (the entry RTX 2050/3050 laptop chips go to the probe from Medium), GTX 16xx, GTX 1070/1080, Titan
    if (/rtx\s*(20[5]0|30[45]0)/i.test(r)) return false;
    return /\brtx\b|gtx\s*16\d0|gtx\s*10[78]0|titan/i.test(r);
  }
  if (fam === 'amd-dgpu') {
    // RX 5600 and up, RX 6000/7000/9000 series
    return /rx\s*(5[6-9]00|[679]\d{3})/i.test(r);
  }
  return false;
}

export interface PriorInput {
  renderer: string;
  /** navigator.deviceMemory (GB), when the browser reports it. */
  deviceMemory?: number | undefined;
  /** navigator.hardwareConcurrency. */
  cores?: number | undefined;
}

export interface Prior {
  tier: Tier;
  gpu: GpuClass;
  /** A software renderer: LOW with the 30 fps cap, and the probe is skipped. */
  software: boolean;
  /** Why (for the log). */
  reason: string;
}

/** The first guess. Conservative: unknown and integrated GPUs never start on High. */
export function prior(input: PriorInput): Prior {
  const r = input.renderer || '';
  const gpu = gpuFamily(r);
  if (gpu === 'software') return { tier: 'low', gpu, software: true, reason: 'software renderer' };
  let tier: Tier;
  let reason: string;
  switch (gpu) {
    case 'nvidia':
    case 'amd-dgpu':
      tier = strongDiscrete(r, gpu) ? 'high' : 'medium';
      reason = tier === 'high' ? 'strong discrete GPU' : 'older or mobile discrete GPU';
      break;
    case 'apple-m':
    case 'apple-gpu':
      tier = 'medium';
      reason = 'Apple GPU (the probe promotes the strong ones)';
      break;
    case 'intel-xe':
      tier = 'medium';
      reason = 'Intel Xe / Arc';
      break;
    case 'amd-igpu':
      tier = /\b[6-9]80m\b|\b890m\b/i.test(r) ? 'medium' : 'low';
      reason = 'AMD integrated GPU';
      break;
    case 'intel-old':
    case 'mobile':
      tier = 'low';
      reason = gpu === 'mobile' ? 'mobile GPU' : 'older Intel integrated GPU';
      break;
    default:
      tier = 'medium';
      reason = 'unknown GPU';
  }
  const mem = input.deviceMemory;
  if (mem !== undefined && mem > 0) {
    if (mem <= 2) { tier = 'low'; reason += ', 2 GB memory or less'; }
    else if (mem <= 4) { const t = minTier(tier, 'medium'); if (t !== tier) reason += ', 4 GB memory'; tier = t; }
  }
  const cores = input.cores;
  if (cores !== undefined && cores > 0 && cores <= 4) {
    const t = minTier(tier, 'medium');
    if (t !== tier) reason += ', 4 cores or fewer';
    tier = t;
  }
  return { tier, gpu, software: false, reason };
}

// ---- small helpers ---------------------------------------------------------------------------------

/** FNV-1a, hex: a local fingerprint of the renderer string (never sent anywhere). */
export function localHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Screen size class (CSS px rounded to 160, DPR to 0.5): a new monitor re-probes. */
export function screenClass(cssW: number, cssH: number, dpr: number): string {
  const r = (v: number) => Math.round(v / 160) * 160;
  return `${r(cssW)}x${r(cssH)}@${Math.round(Math.min(dpr, 3) * 2) / 2}`;
}

export const REFRESH_SNAPS = [30, 48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 240] as const;

/** Snap a rate (Hz) to the nearest common display rate. */
export function snapRefresh(hz: number): number {
  let best = 60;
  let d = Infinity;
  for (const s of REFRESH_SNAPS) {
    const e = Math.abs(s - hz);
    if (e < d) { d = e; best = s; }
  }
  return best;
}

/** A window with an interval longer than this (ms) held a long task: it says nothing about the display. */
export const REFRESH_LONG_TASK_MS = 60;
/** Most intervals must sit on a whole number of periods (1 to 4) of the candidate rate... */
export const REFRESH_ON_GRID = 0.6;
/** ...and some of them on exactly one period (a slow GPU still draws a few light frames). */
export const REFRESH_ONE_PERIOD = 0.1;

/** How close (ms) an interval must sit to a multiple of the period: 4 % of it, 0.35 to 0.8 ms. */
const gridTolerance = (periodMs: number): number => Math.min(0.8, Math.max(0.35, periodMs * 0.04));

/**
 * Display refresh from rAF intervals (ms). Every common rate is a candidate, fastest first; the
 * display's rate is the fastest one on whose vsync grid MOST intervals sit (1 to 4 periods: missed
 * frames land a whole vsync later) with at least a few on exactly one period. Under load, a frame
 * that starts late gives a long interval and then a short catch-up one, both between two vsyncs:
 * the pair sums to whole periods, so it counts for the true rate and never reads as a faster display
 * (a 60 Hz screen read 72 or 75 Hz from the 10th percentile). With vsync off the intervals follow the GPU, not a grid: no rate wins
 * and the answer is null (it read 120, 165 or 240). A window with a long task is not used at all.
 * Needs at least 30 intervals; else null.
 */
export function estimateRefresh(intervals: readonly number[]): number | null {
  const v = intervals.filter((x) => x > 2);
  if (v.length < 30) return null;
  if (v.some((x) => x > REFRESH_LONG_TASK_MS)) return null;
  for (let r = REFRESH_SNAPS.length - 1; r >= 0; r--) {
    const hz = REFRESH_SNAPS[r]!;
    const period = 1000 / hz;
    const tol = gridTolerance(period);
    const periods = (x: number): number => {
      const k = Math.round(x / period);
      return k >= 1 && k <= 4 && Math.abs(x - k * period) <= tol ? k : 0;
    };
    let onGrid = 0;
    let one = 0;
    for (let i = 0; i < v.length; i++) {
      const k = periods(v[i]!);
      if (k) {
        onGrid++;
        if (k === 1) one++;
      } else if (i + 1 < v.length && periods(v[i]! + v[i + 1]!) >= 2) {
        // a frame that started late and the short one after it: together they are back on the grid
        onGrid += 2;
        i++;
      }
    }
    if (onGrid >= v.length * REFRESH_ON_GRID && one >= v.length * REFRESH_ONE_PERIOD) return hz;
  }
  return null;
}
