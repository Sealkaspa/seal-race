/**
 * The runtime quality controller: one ladder, judged in 0.5 s windows.
 *
 *  - A window is BAD with >= 10 % missed frames (interval > 1.25 x the target) or a median >= 1.1 x the
 *    target; GOOD with < 1 % misses and the main thread under 0.6 x the target; anything in between
 *    is the dead band and holds.
 *  - Down one rung after 2 bad windows in a row; down two at once (panic) when two windows in a row have
 *    a median >= 1.8 x the target.
 *  - Up one rung after `upWait` seconds of good windows (4 s at first). A step down within 6 s of a
 *    step up doubles the wait (max 60 s) and counts a flip; 3 flips lock the climb for the race.
 *  - Main-thread bound (the window's 90th percentile of main-thread work > 0.75 x the target: the
 *    frames that miss are the heavy ones, which the median never sees), or a resolution step that did not help
 *    (verify by effect: the mean interval of the next 2 windows < 5 % better than the 2 before; the
 *    mean, not the median, because under vsync the median sits at 16.7 ms until half the frames
 *    miss): only the CPU rungs are walked.
 *  - Holds (loading, warm-up, countdown, the first seconds after GO, the Esc menu, a hidden or
 *    blurred tab, any interval over 250 ms) reset the window and the counters; a 1.5 s cool-down
 *    follows every change. A single spike never steps.
 *
 * Pure: no DOM, no three.js. render/look/governor.tsx feeds it frames and applies its stack.
 */
import { LADDERS, demoteDepth, nextRung } from './ladder.ts';
import type { QualityTier } from '../look/profile.ts';

export const WINDOW_S = 0.5;
export const DOWN_MISS = 0.1;
export const DOWN_MED = 1.1;
export const UP_MISS = 0.01;
export const UP_WORK = 0.6;
export const PANIC_MED = 1.8;
export const CPU_SHARE = 0.75;
export const COOL_S = 1.5;
export const MISS_FACTOR = 1.25;

export interface WindowStats {
  n: number;
  miss: number;
  med: number;
  mean: number;
  /** Main-thread work per frame (ms): the median (a GOOD window) and the 90th percentile (CPU-bound). */
  work: number;
  workP90: number;
  bound: 'cpu' | 'gpu';
}

export interface StepEvent {
  dir: 1 | -1;
  /** Rung index pushed (down) or popped (up). */
  rung: number;
  depth: number;
  why: 'gpu' | 'cpu' | 'panic' | 'headroom';
  w: WindowStats;
  at: number;
}

/** Per-race statistics, for the end-of-race report and cross-race learning. */
export interface RaceStats {
  frames: number;
  misses: number;
  /** Seconds at each stack depth (index = depth). */
  depthTime: number[];
  maxDepth: number;
  steps: number;
  /** Frame intervals at full quality (depth 0), HIST_BIN_MS bins: Auto's measured headroom. */
  hist: number[];
}

/** Bin width (ms) of the per-race interval histogram; the last bin holds everything above. */
export const HIST_BIN_MS = 0.25;
export const HIST_BINS = 256;

/** 90th percentile of an interval histogram (upper bin edge, ms); 0 with fewer than 300 frames. */
export function histP90(hist: readonly number[]): number {
  const n = hist.reduce((a, b) => a + b, 0);
  if (n < 300) return 0;
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i]!;
    if (acc >= 0.9 * n) return (i + 1) * HIST_BIN_MS;
  }
  return hist.length * HIST_BIN_MS;
}

const quantile = (v: number[], q: number): number => {
  if (!v.length) return 0;
  const s = v.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * q))]!;
};
const med = (v: number[]): number => quantile(v, 0.5);

export class QualityController {
  tier: QualityTier;
  /** Rungs applied, in the order they were pushed. */
  stack: number[] = [];
  /** Target frame time (ms): 1000 / min(60, refresh), or 1000 / 30 with the cap. */
  targetMs = 1000 / 60;
  /** Off: the stack stays empty ("Adjust resolution automatically" off, or a test freeze). */
  enabled = true;
  frozen = false;
  upWait = 4;
  flips = 0;
  locked = false;
  resIneffective = false;
  readonly log: StepEvent[] = [];
  race: RaceStats = QualityController.emptyRace();

  private win = { t: 0, dts: [] as number[], works: [] as number[] };
  private prev: WindowStats | null = null;
  private bad = 0;
  private good = 0;
  private coolUntil = -1;
  private lastUp = -1e9;
  private verify: { before: number; windows: number[] } | null = null;
  private recent: number[] = [];

  constructor(tier: QualityTier) {
    this.tier = tier;
  }

  static emptyRace(): RaceStats {
    return { frames: 0, misses: 0, depthTime: [], maxDepth: 0, steps: 0, hist: new Array<number>(HIST_BINS).fill(0) };
  }

  get depth(): number {
    return this.stack.length;
  }

  /** A new tier: the ladder starts from the top. */
  setTier(t: QualityTier): void {
    if (t === this.tier) return;
    this.tier = t;
    this.stack = [];
    this.resetSignals();
    this.upWait = 4;
    this.flips = 0;
    this.locked = false;
  }

  /** A new race: the stack is kept (the next race starts where the last settled), the per-race state is not. */
  beginRace(): void {
    this.race = QualityController.emptyRace();
    this.flips = 0;
    this.locked = false;
    this.resIneffective = false;
    this.resetSignals();
  }

  resetSignals(): void {
    this.win = { t: 0, dts: [], works: [] };
    this.prev = null;
    this.bad = 0;
    this.good = 0;
    this.verify = null;
  }

  /** Hand-set the depth (tests, `__quality.rung(n)`): pushes rungs in ladder order. */
  setDepth(n: number): void {
    this.stack = [];
    for (let i = 0; i < n; i++) {
      const r = nextRung(this.tier, this.stack, false);
      if (r < 0) break;
      this.stack.push(r);
    }
  }

  /**
   * One frame. `dtMs` = interval since the last frame, `workMs` = main-thread time of this frame,
   * `now` = seconds, `held` = a hold is active, `counted` = the frame counts for the race statistics.
   * Returns a step when the ladder moved.
   */
  frame(dtMs: number, workMs: number, now: number, held: boolean, counted = false): StepEvent | null {
    if (counted && dtMs > 0 && dtMs <= 250) {
      const r = this.race;
      r.frames++;
      if (dtMs > MISS_FACTOR * this.targetMs) r.misses++;
      r.depthTime[this.depth] = (r.depthTime[this.depth] ?? 0) + dtMs / 1000;
      if (this.depth > r.maxDepth) r.maxDepth = this.depth;
      if (this.depth === 0) r.hist[Math.min(HIST_BINS - 1, Math.floor(dtMs / HIST_BIN_MS))]!++;
    }
    if (!this.enabled) {
      if (this.stack.length) this.stack = [];
      this.resetSignals();
      return null;
    }
    if (held || dtMs > 250 || this.frozen) {
      this.resetSignals();
      return null;
    }
    const w = this.win;
    w.t += dtMs / 1000;
    w.dts.push(dtMs);
    w.works.push(workMs);
    if (w.t < WINDOW_S) return null;
    const T = this.targetMs;
    const stats: WindowStats = {
      n: w.dts.length,
      miss: w.dts.filter((d) => d > MISS_FACTOR * T).length / w.dts.length,
      med: med(w.dts),
      mean: w.dts.reduce((a, b) => a + b, 0) / w.dts.length,
      work: med(w.works),
      workP90: quantile(w.works, 0.9),
      bound: 'gpu',
    };
    // CPU-bound when the heavy frames are heavy on the main thread: a lower resolution cannot help them
    stats.bound = stats.workP90 > CPU_SHARE * T ? 'cpu' : 'gpu';
    this.win = { t: 0, dts: [], works: [] };
    return this.onWindow(stats, now);
  }

  private onWindow(w: WindowStats, now: number): StepEvent | null {
    const T = this.targetMs;
    const prev = this.prev;
    this.prev = w;
    this.recent.push(w.mean);
    if (this.recent.length > 4) this.recent.shift();
    // verify by effect: did the last resolution step make frames faster?
    if (this.verify) {
      this.verify.windows.push(w.mean);
      if (this.verify.windows.length >= 2) {
        const after = (this.verify.windows[0]! + this.verify.windows[1]!) / 2;
        if (after > this.verify.before * 0.95) this.resIneffective = true;
        this.verify = null;
      }
    }
    if (now < this.coolUntil) { this.bad = 0; this.good = 0; return null; }
    const last = LADDERS[this.tier].length;
    if (prev && w.med >= PANIC_MED * T && prev.med >= PANIC_MED * T && this.depth < last) return this.down(w, now, 'panic', 2);
    if (w.miss >= DOWN_MISS || w.med >= DOWN_MED * T) { this.bad++; this.good = 0; }
    else if (w.miss < UP_MISS && w.work < UP_WORK * T) { this.good++; this.bad = 0; }
    else { this.bad = 0; this.good = 0; }
    if (this.bad >= 2 && this.depth < last) {
      const why = w.bound === 'cpu' || this.resIneffective ? 'cpu' : 'gpu';
      return this.down(w, now, why, 1);
    }
    if (!this.locked && this.depth > 0 && this.good * WINDOW_S >= this.upWait) return this.up(w, now);
    return null;
  }

  private down(w: WindowStats, now: number, why: StepEvent['why'], n: number): StepEvent | null {
    if (now - this.lastUp < 6) {
      this.upWait = Math.min(60, this.upWait * 2);
      this.flips++;
      if (this.flips >= 3) this.locked = true;
    }
    const cpuOnly = why === 'cpu';
    let pushed = -1;
    let resStep = false;
    for (let i = 0; i < n; i++) {
      const r = nextRung(this.tier, this.stack, cpuOnly);
      if (r < 0) break;
      this.stack.push(r);
      pushed = r;
      if (LADDERS[this.tier][r]!.scale !== undefined) resStep = true;
    }
    if (pushed < 0) { this.bad = 0; return null; }
    const recent = this.recent.slice(-2);
    const before = recent.reduce((a, b) => a + b, 0) / Math.max(1, recent.length);
    // only a step taken while frames were clearly late can show its effect
    if (resStep && before > 1.05 * this.targetMs) this.verify = { before, windows: [] };
    return this.changed(1, pushed, why, w, now);
  }

  private up(w: WindowStats, now: number): StepEvent | null {
    const r = this.stack.pop();
    if (r === undefined) return null;
    this.lastUp = now;
    return this.changed(-1, r, 'headroom', w, now);
  }

  private changed(dir: 1 | -1, rung: number, why: StepEvent['why'], w: WindowStats, now: number): StepEvent {
    this.coolUntil = now + COOL_S;
    this.bad = 0;
    this.good = 0;
    this.race.steps++;
    if (this.depth > this.race.maxDepth) this.race.maxDepth = this.depth;
    const ev: StepEvent = { dir, rung, depth: this.depth, why, w, at: now };
    this.log.push(ev);
    if (this.log.length > 60) this.log.shift();
    return ev;
  }

  /**
   * Summary of the race so far: miss %, deepest depth, median depth, share of time in the demotion zone,
   * and the 90th percentile frame interval at full quality (0 with fewer than 300 such frames).
   */
  summary(): { missPct: number; rungMax: number; rungP50: number; deepShare: number; frames: number; p90Ms: number } {
    const r = this.race;
    const total = r.depthTime.reduce((a, b) => a + (b ?? 0), 0);
    let acc = 0;
    let p50 = 0;
    for (let d = 0; d < r.depthTime.length; d++) {
      acc += r.depthTime[d] ?? 0;
      if (acc >= total / 2) { p50 = d; break; }
    }
    const zone = demoteDepth(this.tier);
    let deep = 0;
    for (let d = zone; d < r.depthTime.length; d++) deep += r.depthTime[d] ?? 0;
    return {
      missPct: r.frames ? (100 * r.misses) / r.frames : 0,
      rungMax: r.maxDepth,
      rungP50: p50,
      deepShare: total > 0 ? deep / total : 0,
      frames: r.frames,
      p90Ms: histP90(r.hist),
    };
  }
}

export type { QualityTier };
