/**
 * Which key presses a tick takes (game/loop.ts). Pure, unit-tested.
 *
 * A frame that steps several ticks (2 in the 30 fps mode) covers several ticks of wall-clock time.
 * Tick i of the frame ends at `now - (acc_i - DT)`, where acc_i is the accumulator before that tick;
 * it takes the presses made up to then. The frame's last tick takes everything left, so nothing ever
 * waits longer than it did before (at 60 fps every frame steps one tick: unchanged).
 */

/** performance.now() end time of each tick the frame will step; the last is Infinity (takes the rest). */
export function tickEnds(nowMs: number, accSec: number, dtSec: number, maxSteps: number): number[] {
  const n = Math.min(maxSteps, Math.floor(accSec / dtSec + 1e-9));
  const out: number[] = [];
  let acc = accSec;
  for (let i = 0; i < n; i++) {
    out.push(i < n - 1 ? nowMs - (acc - dtSec) * 1000 : Infinity);
    acc -= dtSec;
  }
  return out;
}

/** Split a time-ordered queue at `before`: the presses a tick takes, and those left. */
export function takeUpTo<T extends { t: number }>(queue: T[], before: number): T[] {
  let n = 0;
  while (n < queue.length && queue[n]!.t <= before) n++;
  return queue.splice(0, n);
}
