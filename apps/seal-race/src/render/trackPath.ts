/**
 * Track path: ONE smooth Catmull-Rom spline for the whole course, read from
 * the per-track data file (src/tracks/<track>.json: control points with x, y, z
 * and roll, plus named section markers).
 *
 * The simulation's section lengths (integer mm) stay authoritative: each sim
 * section [start, end] is mapped linearly onto its marked span of the spline,
 * measured by arc length. So sim distance s lands on exactly one spline point,
 * and editing the spline never changes a result (the sim never reads it).
 *
 * The spline is then sampled every 0.5 m of SIM distance into frames
 * (point, tangent, right, up incl. roll) that every renderer uses.
 * World convention: +Y up; a positive roll banks the right side down.
 */
import { CatmullRomCurve3, Matrix4, Quaternion, Vector3 } from 'three';
import type { SectionKind, TrackBranch, TrackDef } from '../game/sim';
import { buildSpline } from '../tracks/spline';
import type { SectionShape } from '../tracks/spline';

export interface TrackData {
  laneWidth: number;
  roadHalfWidth: number;
  floorY: number;
  /** [x, y, z, rollDeg] */
  points: [number, number, number, number][];
  /**
   * Control point index where each section starts, in course order; 'line' is
   * the finish line. A kind may repeat (the fish S-curve is two 'fish'
   * sections); sim sections are matched to markers in order.
   */
  markers: { section: string; point: number }[];
  props: PropRule[];
  /** Per section kind: left/right, or inside/outside of the section's turn. */
  terrain: Record<string, { left?: SideTerrain; right?: SideTerrain; inside?: SideTerrain; outside?: SideTerrain }>;
  /** Environment builder: 'glacier' (default) or 'canyon' (Track.tsx picks the set). */
  style?: 'glacier' | 'canyon';
  /** Presentation of each sim branch, by route id (see BranchShape). */
  branches?: Record<string, BranchShape>;
  /**
   * Per-section spline shape overrides ("kind#n" or "kind"): the course is built
   * from the sim's sections at load (src/tracks/spline.ts); `points`/`markers` are only a fallback.
   */
  shape?: Record<string, SectionShape>;
  /** Canyon-style environment settings (walls, roofs, lake); free-form, read by the canyon builder. */
  canyon?: Record<string, unknown>;
}

/**
 * How a branch route is drawn (the sim only knows its length and anchors).
 * dive: down through the hole to `depth` (m, from the sim), `swing` metres
 * sideways under the lake (sign = side), and back up at the exit.
 * waterfall: a smooth chord from the split to the merge, bowed `bow` metres
 * (positive = to the right of the chord).
 */
export interface BranchShape {
  swing?: number;
  bow?: number;
  /** Waterfall passage: how far the main heading carries at the split / merge (x the half chord, default 1). */
  ease?: number;
  /** Waterfall passage: the frozen falls' width (m, default 24). */
  fallsW?: number;
  /** Geometric metres of the descent / ascent (dive). */
  down?: number;
  up?: number;
}

export interface SideTerrain {
  /** Glacier: ledge, icewall, river, inside. Canyon: wall, chasm, lake, pool, cavern, low, pit (a sheer drop into the zigzag pit). */
  type: 'ledge' | 'icewall' | 'river' | 'inside' | 'wall' | 'chasm' | 'lake' | 'pool' | 'cavern' | 'low' | 'pit';
  shoulder: number;
  berm?: number;
  /** Paler glacier colours (the finish's cliffs) instead of the saturated main-downhill wall. */
  pale?: boolean;
  /** Canyon: wall height (m), lake width (m). */
  height?: number;
  width?: number;
  /** Canyon: how far the snowy top beyond a wall reaches (m, default 70). */
  plateau?: number;
  /** Canyon: the berm fades out toward the section's ends (where a branch splits off). */
  bermFade?: boolean;
}

export interface PropRule {
  model: string;
  /** Section kind, or 'line' for distances relative to the finish line. */
  section: string;
  side: 'left' | 'right' | 'both' | 'inside' | 'outside' | 'lane' | 'shoulder-left' | 'shoulder-right' | 'shoulder-both';
  /** Metres beyond the berm (or the lane for side = lane). */
  offset: number;
  every?: number;
  /** Explicit distances (m) from the section start (negative = from its end). */
  at?: number[];
  from?: number;
  to?: number;
  jitter?: number;
  scale?: number;
  h?: number;
  lane?: number;
  bunting?: boolean;
  /** Fixed yaw (radians, mirrored on the left side), or a random yaw per instance. */
  yaw?: number;
  spin?: boolean;
  /** Extra vertical scale (tall pillars). */
  sy?: number;
}

/** Distance between the five invisible lane positions, metres. */
export let LANE_W = 1.8;
/** Half width of the slide surface on a normal stretch (5 lanes + margin). */
export let HALF_W = 5.6;
/**
 * Lane drawn on the track's centre line: 2 on the five-lane tracks. Set with LANE_W / HALF_W when a race's path is picked (applyLanes).
 */
export let LANE_C = 2;
/** Wider start platform so 16 pods (2 rows of 8) fit. */
export const START_HALF_W = 8.6;
const STEP = 0.5;

export interface SectionSpan {
  kind: SectionKind;
  from: number;
  to: number;
  turnDeg: number;
}

/** A branch route's own frames (dive tunnel, waterfall shortcut), sampled like the main path. */
export interface BranchPath {
  id: number;
  kind: 'dive' | 'waterfall' | 'crack';
  def: TrackBranch;
  /** Route length (sim), metres. */
  length: number;
  fromS: number;
  toS: number;
  /** Lateral of the branch's centre lane on the main track (its frames are centred so lateralOfLane() still applies). */
  latC: number;
  s0: number;
  n: number;
  pos: Float32Array;
  tan: Float32Array;
  right: Float32Array;
  up: Float32Array;
}

/**
 * Route-virtual distance: a seal on branch k at route-local s is drawn at
 * s + k * ROUTE_BASE, so every renderer that calls frameAt(path, s) places it
 * on the branch without knowing about routes. Main-track s stays as is.
 */
export const ROUTE_BASE = 10000;
/** Lead-in / lead-out of a branch's frames (they follow the main track there). */
const BRANCH_LEAD = 24;

export interface TrackPath {
  /** First sample's s (metres, negative: the lead-in). */
  s0: number;
  step: number;
  n: number;
  /** Sim track length (finish line), metres. */
  length: number;
  /** Last rendered s (run-out end). */
  end: number;
  pos: Float32Array;
  tan: Float32Array;
  right: Float32Array;
  up: Float32Array;
  /** Signed curvature (1/m of sim distance), positive = turning right. */
  curv: Float32Array;
  spans: SectionSpan[];
  data: TrackData;
  branches: BranchPath[];
  /** What the path was built from (the chunk worker rebuilds the same path from it). */
  source?: { track: TrackDef; data: TrackData };
  /** Centre lane (LANE_C) of this track. */
  laneC: number;
}

/** Virtual s of route-local distance sLocal (metres) on route `route` (0 = main). */
export function routeS(route: number, sLocal: number): number {
  return route > 0 ? route * ROUTE_BASE + sLocal : sLocal;
}

/** Route id of a virtual s (0 = main). */
export function routeOfS(sM: number): number {
  return sM > ROUTE_BASE / 2 ? Math.round(sM / ROUTE_BASE) : 0;
}

/** Main-track-equivalent distance of a virtual s (m), for streaming and zones. */
export function mainSOf(path: TrackPath, sM: number): number {
  const k = routeOfS(sM);
  if (!k) return sM;
  const b = path.branches[k - 1];
  if (!b) return sM;
  const l = sM - k * ROUTE_BASE;
  if (l < 0) return b.fromS + l;
  if (l > b.length) return b.toS + (l - b.length);
  return b.fromS + (l / b.length) * (b.toS - b.fromS);
}

/** Branch a virtual s lies on (inside its own length), or null. */
export function branchAtS(path: TrackPath, sM: number): BranchPath | null {
  const k = routeOfS(sM);
  return k ? path.branches[k - 1] ?? null : null;
}

export function lateralOfLane(laneFloat: number): number {
  return (laneFloat - LANE_C) * LANE_W;
}

/** Make this path's lane geometry current (lane width, road half width, centre lane): the race being drawn. */
export function applyLanes(path: TrackPath): void {
  LANE_W = path.data.laneWidth;
  HALF_W = path.data.roadHalfWidth;
  LANE_C = path.laneC;
}

/** Surface half width at s: the start platform funnels into the 5-lane run. */
export function halfWidthAt(sM: number): number {
  if (sM <= 12) return START_HALF_W;
  if (sM >= 34) return HALF_W;
  const t = (sM - 12) / 22;
  const k = t * t * (3 - 2 * t);
  return START_HALF_W + (HALF_W - START_HALF_W) * k;
}

export function buildTrackPath(track: TrackDef, dataIn: TrackData): TrackPath {
  // the course follows the sim's sections (90 s layouts; lengths may still move): generate it
  let data = dataIn;
  if (dataIn.shape) {
    const g = buildSpline(track.sections, dataIn.shape);
    data = { ...dataIn, points: g.points, markers: g.markers, floorY: Math.min(dataIn.floorY, Math.floor(g.minY - 30)) };
  }
  LANE_W = data.laneWidth;
  HALF_W = data.roadHalfWidth;
  LANE_C = 2;
  const pts = data.points.map(([x, y, z]) => new Vector3(x, y, z));
  const curve = new CatmullRomCurve3(pts, false, 'centripetal');
  const DIV = 8000;
  curve.arcLengthDivisions = DIV;
  const lengths = curve.getLengths(DIV);
  const total = lengths[DIV]!;
  const N = pts.length;
  // arc length of control point i (the curve passes through it at t = i/)
  const arcOfPoint = (i: number) => lengths[Math.round((i / (N - 1)) * DIV)]!;

  // sim section boundaries (metres) and their spline arc spans
  const simStart: number[] = [];
  let acc = 0;
  const spans: SectionSpan[] = [];
  for (const sec of track.sections) {
    simStart.push(acc / 1000);
    spans.push({ kind: sec.kind, from: acc / 1000, to: (acc + sec.length) / 1000, turnDeg: sec.turnDeg });
    acc += sec.length;
  }
  const L = acc / 1000;
  // match sim sections to markers in order; a marker the sim does not use
  // (e.g. a second fish half while the sim has one fish section) is skipped
  let mi = 0;
  const arcStart = track.sections.map((sec) => {
    while (mi < data.markers.length && data.markers[mi]!.section !== sec.kind) mi++;
    const m = data.markers[mi];
    if (!m) throw new Error(`track data has no marker for section ${sec.kind}`);
    mi++;
    return arcOfPoint(m.point);
  });
  const line = data.markers.find((m) => m.section === 'line');
  if (!line) throw new Error('track data has no finish line marker');
  const arcLine = arcOfPoint(line.point);

  const arcOfS = (s: number): number => {
    if (s < 0) return arcStart[0]! + s;
    if (s >= L) return arcLine + (s - L);
    let k = simStart.length - 1;
    while (k > 0 && s < simStart[k]!) k--;
    const a = simStart[k]!;
    const b = k + 1 < simStart.length ? simStart[k + 1]! : L;
    const A = arcStart[k]!;
    const B = k + 1 < arcStart.length ? arcStart[k + 1]! : arcLine;
    return A + ((s - a) / (b - a)) * (B - A);
  };

  // roll per arc length, eased between control points
  const rollArc = data.points.map((_, i) => arcOfPoint(i));
  const rollAt = (arc: number): number => {
    let i = 0;
    while (i < N - 2 && arc > rollArc[i + 1]!) i++;
    const a = rollArc[i]!, b = rollArc[i + 1]!;
    const t = b > a ? Math.min(1, Math.max(0, (arc - a) / (b - a))) : 0;
    const k = t * t * (3 - 2 * t);
    const r0 = data.points[i]![3], r1 = data.points[i + 1]![3];
    return ((r0 + (r1 - r0) * k) * Math.PI) / 180;
  };

  const s0 = -Math.min(40, arcStart[0]!);
  const end = L + Math.min(90, total - arcLine);
  const n = Math.floor((end - s0) / STEP) + 1;
  const pos = new Float32Array(n * 3);
  const tan = new Float32Array(n * 3);
  const right = new Float32Array(n * 3);
  const up = new Float32Array(n * 3);
  const curv = new Float32Array(n);
  const P = new Vector3();
  const T = new Vector3();
  const R = new Vector3();
  const U = new Vector3();
  const WUP = new Vector3(0, 1, 0);
  for (let i = 0; i < n; i++) {
    const s = s0 + i * STEP;
    const arc = Math.min(total, Math.max(0, arcOfS(s)));
    const t = curve.getUtoTmapping(arc / total, 0);
    curve.getPoint(t, P);
    curve.getTangent(t, T).normalize();
    R.crossVectors(T, WUP).normalize();
    U.crossVectors(R, T).normalize();
    const b = rollAt(arc);
    const c = Math.cos(b), sn = Math.sin(b);
    pos[i * 3] = P.x; pos[i * 3 + 1] = P.y; pos[i * 3 + 2] = P.z;
    tan[i * 3] = T.x; tan[i * 3 + 1] = T.y; tan[i * 3 + 2] = T.z;
    right[i * 3] = R.x * c - U.x * sn; right[i * 3 + 1] = R.y * c - U.y * sn; right[i * 3 + 2] = R.z * c - U.z * sn;
    up[i * 3] = U.x * c + R.x * sn; up[i * 3 + 1] = U.y * c + R.y * sn; up[i * 3 + 2] = U.z * c + R.z * sn;
  }
  for (let i = 0; i < n - 1; i++) {
    const ax = tan[i * 3]!, az = tan[i * 3 + 2]!, bx = tan[i * 3 + 3]!, bz = tan[i * 3 + 5]!;
    const cross = az * bx - ax * bz; // y of a x b (horizontal heading change)
    curv[i] = -cross / STEP;
  }
  curv[n - 1] = curv[n - 2] ?? 0;
  const main: TrackPath = { s0, step: STEP, n, length: L, end, pos, tan, right, up, curv, spans, data, branches: [], source: { track, data: dataIn }, laneC: LANE_C };
  main.branches = (track.branches ?? []).map((b) => buildBranch(main, b, data.branches?.[String(b.id)] ?? {}));
  return main;
}


function buildBranch(main: TrackPath, def: TrackBranch, shape: BranchShape): BranchPath {
  const fromS = def.fromS / 1000;
  const toS = def.toS / 1000;
  const length = def.length / 1000;
  const lanes = def.lanes;
  const latC = lateralOfLane((lanes[0]! + lanes[lanes.length - 1]!) / 2);
  const f = makeFrame();
  // the seals' centre line (lane latC) as control points: two main-track points
  // before the split, the branch's own shape, two after the merge
  const onMain = (s: number) => { frameAt(main, s, f); return f.p.clone().addScaledVector(f.r, latC); };
  const ctrl: Vector3[] = [onMain(fromS - 8), onMain(fromS)];
  const g = toS - fromS;
  if (def.kind === 'dive') {
    const depth = def.depth / 1000;
    const down = shape.down ?? 9;
    const upM = shape.up ?? 14;
    const swing = shape.swing ?? 0;
    const sm = (x: number) => { const t = Math.min(1, Math.max(0, x)); return t * t * (3 - 2 * t); };
    for (let gm = 2; gm < g - 1; gm += 3) {
      frameAt(main, fromS + gm, f);
      const d = depth * Math.min(sm(gm / down), sm((g - gm) / upM));
      const sw = swing * Math.min(sm((gm - down * 0.5) / (down * 1.6)), sm((g - gm - upM * 0.6) / (upM * 1.4)));
      ctrl.push(f.p.clone().addScaledVector(f.r, latC + sw).addScaledVector(f.u, -d));
    }
  } else if (def.kind === 'crack') {
    // the cracked-wall passage: straight across (the chord) and down under the ground (def.depth), so nothing on the
    // surface (terrain, trees, rocks) reaches into it
    const a = ctrl[1]!;
    const b = onMain(toS);
    const depth = def.depth / 1000;
    for (const u of [0.12, 0.25, 0.4, 0.6, 0.75, 0.88]) {
      ctrl.push(a.clone().lerp(b, u).setY(a.y + (b.y - a.y) * u - depth * Math.pow(Math.sin(Math.PI * u), 0.6)));
    }
  } else {
    // the waterfall passage: two Hermite arcs, split -> the passage's middle (the chord's middle, moved
    // `bow` m to the right of the chord; negative: toward the main bend) -> merge. Both ends leave and
    // rejoin along the main track's own heading, so the seal does not snap sideways; `ease` scales the end
    // tangents (x the half chord): how far the main heading carries before the arc bends in, which also
    // lengthens the drawn passage toward the sim's route length
    const a = ctrl[1]!;
    const b = onMain(toS);
    frameAt(main, fromS, f);
    const ta = f.t.clone();
    frameAt(main, toS, f);
    const tb = f.t.clone();
    const dir = b.clone().sub(a);
    const side = new Vector3(0, 1, 0).cross(dir).normalize().negate(); // right of the chord
    const mid = a.clone().lerp(b, 0.5).addScaledVector(side, shape.bow ?? 0);
    const tm = dir.clone().normalize();
    const ease = shape.ease ?? 1;
    const herm = (p0: Vector3, m0: Vector3, p1: Vector3, m1: Vector3, u: number) => {
      const u2 = u * u, u3 = u2 * u;
      return p0.clone().multiplyScalar(2 * u3 - 3 * u2 + 1).addScaledVector(m0, u3 - 2 * u2 + u)
        .addScaledVector(p1, -2 * u3 + 3 * u2).addScaledVector(m1, u3 - u2);
    };
    const h0 = a.distanceTo(mid), h1 = mid.distanceTo(b);
    const halves: [Vector3, Vector3, Vector3, Vector3][] = [
      [a, ta.clone().multiplyScalar(h0 * ease), mid, tm.clone().multiplyScalar(h0)],
      [mid, tm.clone().multiplyScalar(h1), b, tb.clone().multiplyScalar(h1 * ease)],
    ];
    const K = 8;
    for (const [p0, m0, p1, m1] of halves) for (let k = 1; k <= K; k++) ctrl.push(herm(p0, m0, p1, m1, k / K)); // ends on b
    // the lead points: the first / last inner sample mirrored across the main heading, so the centripetal
    // spline's tangent at the split and the merge is exactly the main track's
    const mirror = (p: Vector3, q: Vector3, t: Vector3) => {
      const v = q.clone().sub(p);
      return p.clone().sub(t.clone().multiplyScalar(2 * v.dot(t)).sub(v));
    };
    ctrl[0] = mirror(a, ctrl[2]!, ta);
    ctrl.push(mirror(b, ctrl[ctrl.length - 2]!, tb));
  }
  if (def.kind === 'dive' || def.kind === 'crack') ctrl.push(onMain(toS), onMain(toS + 8));
  const curve = new CatmullRomCurve3(ctrl, false, 'centripetal');
  const DIV = 2000;
  curve.arcLengthDivisions = DIV;
  const lens = curve.getLengths(DIV);
  const N = ctrl.length;
  const arcAt = (i: number) => lens[Math.round((i / (N - 1)) * DIV)]!;
  const a0 = arcAt(1), a1 = arcAt(N - 2), total = lens[DIV]!;
  const s0 = -BRANCH_LEAD;
  const n = Math.floor((length + 2 * BRANCH_LEAD) / STEP) + 1;
  const pos = new Float32Array(n * 3), tan = new Float32Array(n * 3), right = new Float32Array(n * 3), up = new Float32Array(n * 3);
  const P = new Vector3(), T = new Vector3(), R = new Vector3(), U = new Vector3(), WUP = new Vector3(0, 1, 0);
  for (let i = 0; i < n; i++) {
    const s = s0 + i * STEP;
    if (s < 0 || s > length) {
      // lead-in / lead-out: exactly the main track's frames
      frameAt(main, s < 0 ? fromS + s : toS + (s - length), f);
      P.copy(f.p); T.copy(f.t); R.copy(f.r); U.copy(f.u);
    } else {
      const t = curve.getUtoTmapping((a0 + (s / length) * (a1 - a0)) / total, 0);
      curve.getPoint(t, P);
      curve.getTangent(t, T).normalize();
      R.crossVectors(T, WUP).normalize();
      U.crossVectors(R, T).normalize();
      P.addScaledVector(R, -latC);
    }
    pos.set([P.x, P.y, P.z], i * 3); tan.set([T.x, T.y, T.z], i * 3); right.set([R.x, R.y, R.z], i * 3); up.set([U.x, U.y, U.z], i * 3);
  }
  return { id: def.id, kind: def.kind, def, length, fromS, toS, latC, s0, n, pos, tan, right, up };
}

export interface Frame {
  p: Vector3;
  t: Vector3;
  r: Vector3;
  u: Vector3;
}

export function makeFrame(): Frame {
  return { p: new Vector3(), t: new Vector3(), r: new Vector3(), u: new Vector3() };
}

function lerp3(arr: Float32Array, i: number, f: number, out: Vector3): Vector3 {
  const a = i * 3;
  const b = a + 3;
  return out.set(
    arr[a]! + (arr[b]! - arr[a]!) * f,
    arr[a + 1]! + (arr[b + 1]! - arr[a + 1]!) * f,
    arr[a + 2]! + (arr[b + 2]! - arr[a + 2]!) * f,
  );
}

/**
 * Frame (point + orthonormal-ish basis) at sim distance sM metres. A
 * route-virtual s (routeS) gives the frame on that branch.
 */
export function frameAt(path: TrackPath, sM: number, out: Frame): Frame {
  let src: { s0: number; n: number; pos: Float32Array; tan: Float32Array; right: Float32Array; up: Float32Array } = path;
  if (sM > ROUTE_BASE / 2) {
    const k = Math.round(sM / ROUTE_BASE);
    const b = path.branches[k - 1];
    if (b) { src = b; sM -= k * ROUTE_BASE; }
  }
  let x = (sM - src.s0) / STEP;
  if (x < 0) x = 0;
  if (x > src.n - 1.0001) x = src.n - 1.0001;
  const i = Math.floor(x);
  const f = x - i;
  lerp3(src.pos, i, f, out.p);
  lerp3(src.tan, i, f, out.t).normalize();
  lerp3(src.right, i, f, out.r).normalize();
  lerp3(src.up, i, f, out.u).normalize();
  return out;
}

/** World point at (s, lateral offset, height above the surface). */
export function pointAt(path: TrackPath, sM: number, lateral: number, height: number, out: Vector3, tmp: Frame): Vector3 {
  frameAt(path, sM, tmp);
  return out.copy(tmp.p).addScaledVector(tmp.r, lateral).addScaledVector(tmp.u, height);
}

export function curvAt(path: TrackPath, sM: number): number {
  sM = mainSOf(path, sM);
  const i = Math.round((sM - path.s0) / path.step);
  return path.curv[Math.min(path.n - 1, Math.max(0, i))] ?? 0;
}

export function spansOf(path: TrackPath, kind: SectionKind): SectionSpan[] {
  return path.spans.filter((s) => s.kind === kind);
}

/** Section kind at s; on a branch (route-virtual s) its route kind, 'dive' or 'waterfall'. */
export function sectionKindAt(path: TrackPath, sM: number): SectionKind | 'dive' | 'pre' | 'post' {
  const b = branchAtS(path, sM);
  if (b) {
    const l = sM - b.id * ROUTE_BASE;
    if (l >= 0 && l <= b.length) return b.kind === 'crack' ? 'tunnel' : b.kind; // the cracked-wall passage is a tunnel (camera, light)
    sM = mainSOf(path, sM);
  }
  if (sM < 0) return 'pre';
  for (const sp of path.spans) if (sM < sp.to) return sp.kind;
  return 'post';
}

/** Model matrix on the track frame: model +Z = travel direction, +Y = surface up. */
export function frameMatrix(path: TrackPath, sM: number, lat: number, h: number, scale = new Vector3(1, 1, 1), yaw = 0): Matrix4 {
  const f = frameAt(path, sM, makeFrame());
  const p = f.p.clone().addScaledVector(f.r, lat).addScaledVector(f.u, h);
  const left = f.r.clone().negate();
  const q = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(left, f.u, f.t));
  if (yaw) q.multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), yaw));
  return new Matrix4().compose(p, q, scale);
}
