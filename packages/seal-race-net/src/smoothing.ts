/**
 * Render-side smoothing of rollback corrections. Presentation only: the sim
 * state stays exact; only where a seal is DRAWN eases toward it.
 *
 * Before a rollback, `capture` records where each seal is drawn now. After the
 * re-simulation, `settle` gets where the corrected state would draw it at the
 * same moment; the difference becomes a per-seal offset that is added to the
 * drawn position and blends away linearly over `blendSec` (100 ms), so a
 * correction is spread over ~6 frames instead of appearing as one jump. A large
 * lateral correction blends no faster than a lane change moves (`maxLaneRate`),
 * so it takes a little longer instead of sliding the seal unnaturally fast.
 *
 * Positions are a distance along the track (metres; on a branch the
 * route-virtual distance) and a lane float. A change of route, or a correction
 * larger than the snap limits, is not smoothed (it would draw the seal sliding
 * through scenery): it snaps, as before.
 */

export interface SmootherOptions {
  /** Time to blend a correction away, seconds (default 0.1). */
  blendSec?: number;
  /** Along-track errors larger than this (m) snap. */
  maxS?: number;
  /** Lateral errors larger than this (lanes) snap. */
  maxLane?: number;
  /** Fastest lateral blend, lanes per second (a lane change: 1 lane in 12 ticks = 5/s). */
  maxLaneRate?: number;
}

export class CorrectionSmoother {
  readonly offS: Float64Array;
  readonly offLane: Float64Array;
  private readonly capS: Float64Array;
  private readonly capLane: Float64Array;
  private readonly capRoute: Int32Array;
  /** Blend speed per seat (units per second), set when a correction lands. */
  private readonly rateS: Float64Array;
  private readonly rateLane: Float64Array;
  private captured = false;
  readonly blendSec: number;
  readonly maxS: number;
  readonly maxLane: number;
  readonly maxLaneRate: number;
  /** Corrections smoothed / snapped (for the debug overlay and tests). */
  smoothed = 0;
  snapped = 0;
  /** Corrections per seat (smoothed or snapped), and the summed size of the sideways ones (lanes): measurement only. */
  readonly perSeat: Int32Array;
  laneSum = 0;

  constructor(seats: number, opts: SmootherOptions = {}) {
    this.offS = new Float64Array(seats);
    this.perSeat = new Int32Array(seats);
    this.offLane = new Float64Array(seats);
    this.capS = new Float64Array(seats);
    this.capLane = new Float64Array(seats);
    this.capRoute = new Int32Array(seats);
    this.rateS = new Float64Array(seats);
    this.rateLane = new Float64Array(seats);
    this.blendSec = opts.blendSec ?? 0.1;
    this.maxS = opts.maxS ?? 6;
    this.maxLane = opts.maxLane ?? 2;
    this.maxLaneRate = opts.maxLaneRate ?? 5;
  }

  /** Before a rollback: where seat `i` is drawn right now (base position, without the offset). */
  capture(i: number, baseS: number, baseLane: number, route: number): void {
    this.capS[i] = baseS + this.offS[i]!;
    this.capLane[i] = baseLane + this.offLane[i]!;
    this.capRoute[i] = route;
    this.captured = true;
  }

  get pending(): boolean {
    return this.captured;
  }

  /** After the re-simulation: where the corrected state draws seat `i` at the same moment. */
  settle(i: number, baseS: number, baseLane: number, route: number): void {
    const dS = this.capS[i]! - baseS;
    const dL = this.capLane[i]! - baseLane;
    if (Math.abs(dS) > 1e-6 || Math.abs(dL) > 1e-6) { this.perSeat[i]!++; this.laneSum += Math.abs(dL); }
    if (route !== this.capRoute[i] || Math.abs(dS) > this.maxS || Math.abs(dL) > this.maxLane) {
      if (Math.abs(dS) > 1e-6 || Math.abs(dL) > 1e-6) this.snapped++;
      this.offS[i] = 0;
      this.offLane[i] = 0;
      return;
    }
    if (Math.abs(dS) > 1e-6 || Math.abs(dL) > 1e-6) this.smoothed++;
    this.offS[i] = dS;
    this.offLane[i] = dL;
    this.rateS[i] = Math.abs(dS) / this.blendSec;
    this.rateLane[i] = Math.min(Math.abs(dL) / this.blendSec, Math.max(this.maxLaneRate, 1e-9));
  }

  /** Done settling every seat. */
  done(): void {
    this.captured = false;
  }

  /** Let the offsets fade; call once per rendered frame. */
  decay(dtSec: number): void {
    const dt = Math.max(0, Math.min(dtSec, 0.25));
    for (let i = 0; i < this.offS.length; i++) {
      this.offS[i] = toward0(this.offS[i]!, this.rateS[i]! * dt);
      this.offLane[i] = toward0(this.offLane[i]!, this.rateLane[i]! * dt);
    }
  }

  /** Drop every offset (a snapshot restore, a new race). */
  clear(): void {
    this.offS.fill(0);
    this.offLane.fill(0);
    this.captured = false;
  }
}

function toward0(x: number, step: number): number {
  if (x > 0) return x > step ? x - step : 0;
  if (x < 0) return x < -step ? x + step : 0;
  return 0;
}
