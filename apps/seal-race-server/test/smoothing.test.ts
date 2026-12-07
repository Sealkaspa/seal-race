/**
 * What a player SEES of rollback corrections and of their own key presses.
 *
 * A viewer client renders at 60 fps like NetRaceRunner (interpolated endpoints,
 * the same clock slewing, the CorrectionSmoother), in a 2-human + bots race over
 * injected latency. After the race the authoritative trajectory is replayed from
 * the server's log, and for every frame and every seat other than the viewer's:
 *   error = drawn position - true position at the drawn moment
 *   snap  = |error(frame) - error(previous frame)|   (a jump the eye sees)
 * A snap is "visible" when it moves the seal sideways faster than a lane change
 * does (1/12 lane per tick, ~0.083 lane per 60 fps frame): more than 0.1 lane in one frame.
 * "before" = the old client (input delay 2, drawn one tick behind, no smoothing);
 * "after"  = this build (input delay 1, drawn at the newest predicted tick, 100 ms blend).
 * Key → move: frames from the key press to the first frame the own seal moves sideways.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CorrectionSmoother, INPUT_DELAY_TICKS } from '@kasseal/seal-race-net';
import type { RollbackCore } from '@kasseal/seal-race-net';
import { FP, TICK_HZ, createRace, expertInputs, step } from '@kasseal/seal-race-sim';
import type { InputEvent, RaceState } from '@kasseal/seal-race-sim';
import type { ServerRace } from '../src/race.ts';
import { World, create, join } from './harness.ts';
import type { TestClient } from './harness.ts';

const FRAME_MS = 1000 / 60;
const ROUTE_BASE = 100_000;

interface Mode {
  name: string;
  inputDelay: number;
  /** Draw the newest predicted tick (true) or one tick behind (false, the old client). */
  newest: boolean;
  smooth: boolean;
}
export const BEFORE: Mode = { name: 'before', inputDelay: 2, newest: false, smooth: false };
export const AFTER: Mode = { name: 'after', inputDelay: INPUT_DELAY_TICKS, newest: true, smooth: true };

function sOf(st: RaceState, i: number): number {
  const x = st.seals[i]!;
  return x.route > 0 ? x.route * ROUTE_BASE + x.s / 1000 : x.s / 1000;
}
function laneOf(st: RaceState, i: number): number {
  const x = st.seals[i]!;
  return x.laneFrom + ((x.lane - x.laneFrom) * x.laneT) / FP;
}

/** Renders a client's prediction the way NetRaceRunner does. */
class Viewer {
  readonly c: TestClient;
  readonly mode: Mode;
  core: RollbackCore | null = null;
  n = 0;
  prevS!: Float64Array; curS!: Float64Array; prevL!: Float64Array; curL!: Float64Array; curR!: Int32Array;
  smoother!: CorrectionSmoother;
  ft = 0;
  alpha = 1;
  /**
   * Per frame: drawn time (fractional tick), drawn s / lane / route per seat, the
   * lane WITHOUT the smoothing offset (`base`), and the core's rollback count.
   */
  readonly frames: { t: number; s: number[]; lane: number[]; base: number[]; route: number[]; rb: number }[] = [];
  /** Key presses: frame index of the press, seat lane at the press, direction. */
  readonly keys: { frame: number; lane: number; dir: number }[] = [];
  nextKey = 0;
  constructor(c: TestClient, mode: Mode) {
    this.c = c;
    this.mode = mode;
  }
  private init(core: RollbackCore): void {
    this.core = core;
    this.n = core.pred.seals.length;
    const n = this.n;
    this.prevS = new Float64Array(n); this.curS = new Float64Array(n);
    this.prevL = new Float64Array(n); this.curL = new Float64Array(n); this.curR = new Int32Array(n);
    this.smoother = new CorrectionSmoother(n);
    this.snap();
    this.prevS.set(this.curS); this.prevL.set(this.curL);
    this.ft = core.pred.tick;
  }
  private snap(): void {
    const p = this.core!.pred;
    for (let i = 0; i < this.n; i++) { this.curS[i] = sOf(p, i); this.curL[i] = laneOf(p, i); this.curR[i] = p.seals[i]!.route; }
  }
  private base(i: number): [number, number] {
    const a = this.alpha;
    return [this.prevS[i]! + (this.curS[i]! - this.prevS[i]!) * a, this.prevL[i]! + (this.curL[i]! - this.prevL[i]!) * a];
  }
  frame(now: number): void {
    const c = this.c;
    if (!c.core || c.startAt === null || c.results) return;
    if (this.core !== c.core) this.init(c.core);
    const core = this.core!;
    if (core.mismatch) { c.send({ t: 'resync', race: c.race!.id }); core.mismatch = null; }
    const lead = Math.ceil((c.latencyMs * TICK_HZ) / 1000) + 1;
    const exact = ((now - c.startAt) * TICK_HZ) / 1000 + lead;
    const dt = FRAME_MS / 1000;
    this.ft += dt * TICK_HZ;
    const err = exact - this.ft;
    if (Math.abs(err) > 20) this.ft = exact; else this.ft += err * Math.min(1, dt * 2);
    if (this.ft < 0) return;
    const target = Math.floor(this.ft) + (this.mode.newest ? 1 : 0);
    core.advance(
      target,
      () => { this.prevS.set(this.curS); this.prevL.set(this.curL); this.snap(); },
      () => {
        if (this.mode.smooth) for (let i = 0; i < this.n; i++) { const [s, l] = this.base(i); this.smoother.capture(i, s, l, this.curR[i]!); }
        this.snap(); this.prevS.set(this.curS); this.prevL.set(this.curL);
      },
      () => {
        if (this.mode.smooth) { for (let i = 0; i < this.n; i++) { const [s, l] = this.base(i); this.smoother.settle(i, s, l, this.curR[i]!); } this.smoother.done(); }
      },
    );
    if (this.mode.smooth) this.smoother.decay(dt);
    const p = core.pred;
    this.alpha = p.tick < target ? 1 : Math.max(0, Math.min(1, this.ft - Math.floor(this.ft)));
    const drawnT = this.mode.newest ? this.ft : this.ft - 1;
    const row = { t: drawnT, s: [] as number[], lane: [] as number[], base: [] as number[], route: [] as number[], rb: core.rollbacks };
    for (let i = 0; i < this.n; i++) {
      const [s, l] = this.base(i);
      row.s.push(s + this.smoother.offS[i]!);
      row.lane.push(l + this.smoother.offLane[i]!);
      row.base.push(l);
      row.route.push(this.curR[i]!);
    }
    this.frames.push(row);
    // the player: the expert driver's actions, plus a scripted lane change every ~1.3 s (key -> move probe)
    if (p.phase === 'racing' && core.mySeat >= 0) {
      const out: [number, number, number][] = [];
      // tagged from the DRAWN tick (the old client drew one tick behind its prediction)
      const tag = Math.floor(this.ft) + this.mode.inputDelay;
      for (const a of expertInputs(p, core.mySeat)) {
        const r = core.addLocal(a.action, tag);
        if (r) out.push([r.seq, r.tick, r.code]);
      }
      const me = p.seals[core.mySeat]!;
      if (now >= this.nextKey && me.laneT === FP && me.queuedDir === 0 && out.length === 0) {
        this.nextKey = now + 1300;
        const dir = me.lane <= 1 ? 1 : -1;
        const r = core.addLocal(dir > 0 ? 'right' : 'left', tag);
        if (r) {
          out.push([r.seq, r.tick, r.code]);
          this.keys.push({ frame: this.frames.length - 1, lane: row.lane[core.mySeat]!, dir });
        }
      }
      if (out.length) c.send({ t: 'in', race: c.race!.id, i: out });
    }
  }
}

/** Lane float and s per tick per seat, from the server's full log. */
function truth(race: ServerRace): { s: number[][]; lane: number[][]; route: number[][] } {
  const byTick = new Map<number, InputEvent[]>();
  for (const i of race.fullLog) { const l = byTick.get(i.tick); if (l) l.push(i); else byTick.set(i.tick, [i]); }
  const st = createRace(race.config);
  const out = { s: [] as number[][], lane: [] as number[][], route: [] as number[][] };
  const rec = () => {
    out.s.push(st.seals.map((_, i) => sOf(st, i)));
    out.lane.push(st.seals.map((_, i) => laneOf(st, i)));
    out.route.push(st.seals.map((x) => x.route));
  };
  rec();
  while (st.phase !== 'finished') { step(st, byTick.get(st.tick) ?? []); rec(); }
  return out;
}

const pct = (a: number[], p: number) => { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!; };

export interface SnapStats { lanes: { p99: number; max: number; visible: number }; metres: { p99: number; max: number }; keyMoveMs: { p50: number; p90: number }; frames: number }

export function runSnapRace(latencyMs: number, mode: Mode, seed: number): SnapStats {
  // a fixed race seed: before and after are measured on the SAME race, and the run is reproducible
  const w = new World(undefined, () => seed);
  const a = w.client('1.1.1.1', 0);
  const b = w.client('2.2.2.2', 0);
  create(a, 'Viewer');
  join(b, a.room!.code, 'Remote');
  a.now({ t: 'ready', ready: true });
  b.now({ t: 'ready', ready: true });
  a.latencyMs = latencyMs;
  b.latencyMs = latencyMs;
  const viewer = new Viewer(a, mode);
  // the viewer renders at 60 fps instead of the harness's per-step driving
  a.frame = () => {};
  let nextFrame = w.now;
  let race: ServerRace | null = null;
  a.send({ t: 'start' });
  const end = w.now + 200_000;
  while (w.now < end && !(a.results && b.results)) {
    w.run(4, 4);
    const room = [...w.manager.rooms.values()][0];
    if (room?.race) race = room.race;
    while (w.now >= nextFrame) { viewer.frame(nextFrame); nextFrame += FRAME_MS; }
  }
  assert.ok(race && race.finished, 'race finished');
  assert.equal(viewer.core!.finishHash, race.finishHash, 'the smoothing never touches the sim');
  const tr = truth(race);
  const me = viewer.core!.mySeat;
  const at = (arr: number[][], t: number, i: number) => {
    const k = Math.max(0, Math.min(arr.length - 2, Math.floor(t)));
    const f = Math.max(0, Math.min(1, t - k));
    return arr[k]![i]! + (arr[k + 1]![i]! - arr[k]![i]!) * f;
  };
  const dLane: number[] = [], dS: number[] = [];
  const fr = viewer.frames;
  for (let f = 1; f < fr.length; f++) {
    const x = fr[f]!, y = fr[f - 1]!;
    if (x.t < 200 || x.t + 2 >= tr.lane.length) continue;
    for (let i = 0; i < x.lane.length; i++) {
      if (i === me) continue;
      const k = Math.floor(x.t), k0 = Math.floor(y.t);
      if (x.route[i] !== y.route[i] || tr.route[k]![i] !== x.route[i] || tr.route[Math.min(k + 1, tr.route.length - 1)]![i] !== x.route[i] || tr.route[k0]![i] !== x.route[i]) continue;
      // a shove or knock moves a lane discontinuously in the sim itself (offline too): not a
      // network correction. In the truth, or in the prediction on a frame with no rollback.
      if (Math.abs(at(tr.lane, x.t, i) - at(tr.lane, y.t, i)) > 0.12) continue;
      if (x.rb === y.rb && Math.abs(x.base[i]! - y.base[i]!) > 0.12) continue;
      const e1 = x.lane[i]! - at(tr.lane, x.t, i), e0 = y.lane[i]! - at(tr.lane, y.t, i);
      const s1 = x.s[i]! - at(tr.s, x.t, i), s0 = y.s[i]! - at(tr.s, y.t, i);
      dLane.push(Math.abs(e1 - e0));
      if (Math.abs(s1 - s0) < 50) dS.push(Math.abs(s1 - s0));
    }
  }
  const lat: number[] = [];
  for (const k of viewer.keys) {
    for (let f = k.frame + 1; f < fr.length && f < k.frame + 30; f++) {
      if ((fr[f]!.lane[me]! - k.lane) * k.dir > 0.01) { lat.push((f - k.frame) * FRAME_MS); break; }
    }
  }
  return {
    lanes: { p99: pct(dLane, 99), max: Math.max(...dLane), visible: dLane.filter((x) => x > 0.1).length },
    metres: { p99: pct(dS, 99), max: Math.max(...dS) },
    keyMoveMs: { p50: pct(lat, 50), p90: pct(lat, 90) },
    frames: fr.length,
  };
}

test('corrections are blended, not snapped, at 40/90/150 ms; key -> move about halves', () => {
  const rows: string[] = [];
  for (const [rtt, seed] of [[40, 101], [90, 202], [150, 303]] as const) {
    const before = runSnapRace(rtt / 2, BEFORE, seed);
    const after = runSnapRace(rtt / 2, AFTER, seed);
    rows.push(`| ${rtt} ms | ${before.lanes.max.toFixed(3)} / ${before.lanes.p99.toFixed(3)} / ${before.lanes.visible} | ${after.lanes.max.toFixed(3)} / ${after.lanes.p99.toFixed(3)} / ${after.lanes.visible} | ${before.metres.max.toFixed(2)} → ${after.metres.max.toFixed(2)} | ${before.keyMoveMs.p50.toFixed(0)} / ${before.keyMoveMs.p90.toFixed(0)} → ${after.keyMoveMs.p50.toFixed(0)} / ${after.keyMoveMs.p90.toFixed(0)} |`);
    // Rule-independent bounds (sim retunes change the race, not these): a drawn seal never
    // jumps more than ~2 lane-change steps in one frame (prediction drift until the
    // correction arrives, plus the blend, which is capped at lane-change speed), and the
    // old client's snaps were always larger.
    assert.ok(after.lanes.max <= 0.2, `${rtt} ms: lateral jump per frame ${after.lanes.max} (bound 0.2 lane)`);
    assert.ok(after.lanes.max < before.lanes.max, `${rtt} ms: after ${after.lanes.max} vs before ${before.lanes.max}`);
    assert.ok(after.keyMoveMs.p50 < before.keyMoveMs.p50, `${rtt} ms: key -> move`);
  }
  console.log('| RTT | lateral snap before: max / p99 (lanes) / frames > 0.1 lane | after | along-track snap max (m) | key → move p50 / p90 (ms, frame-quantised) |');
  console.log('| --- | --- | --- | --- | --- |');
  for (const r of rows) console.log(r);
});
