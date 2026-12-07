/**
 * The 30 fps cap's arithmetic (render/pacing.tsx). Pure, unit-tested.
 *
 * The driver renders on every Nth vsync. N = round(refresh / cap): 60 Hz -> 2, 120 -> 4, 144 -> 5
 * (28.8 fps), 75 -> 2 (37.5 fps). Counting vsyncs instead of comparing times keeps the spacing even.
 */

export function vsyncDivisor(refreshHz: number, capFps: number): number {
  // halves round down (75 Hz -> 2, 37.5 fps), so the cap never drops below 30 on such displays
  return Math.max(1, Math.round((refreshHz > 0 ? refreshHz : 60) / capFps - 0.01));
}

/** The frame rate the cap really gives on a display (the UI shows this). */
export function cappedFps(refreshHz: number, capFps: number): number {
  return (refreshHz > 0 ? refreshHz : 60) / vsyncDivisor(refreshHz, capFps);
}

/**
 * Feed vsync timestamps through the counter: the timestamps of the frames it renders. `late` marks
 * vsyncs whose frame was not ready (the callback runs one vsync later; the counter does not catch up).
 */
export function pacedFrames(vsyncs: readonly number[], div: number, late: ReadonlySet<number> = new Set()): number[] {
  const out: number[] = [];
  let k = 0;
  for (let i = 0; i < vsyncs.length; i++) {
    if (late.has(i)) continue;
    if (++k < div) continue;
    k = 0;
    out.push(vsyncs[i]!);
  }
  return out;
}
