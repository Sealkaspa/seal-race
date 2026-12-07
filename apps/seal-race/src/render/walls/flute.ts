/**
 * Fluted ice walls: reshapes a wall strip into big, soft,
 * rounded vertical columns, like carved glacier ice, and writes the
 * `wallFlute` attribute the wall materials (MAT.canyonIce, MAT.glacier) use
 * for their crest / recess, height and strata shading.
 *
 * Input: a strip made by `extrude()` (trackGeometry.ts): a grid of rows along
 * the track (uv.y × 4 = s in metres) by profile columns (uv.x × 4 = lateral).
 * The grid is refined (rows every `rowStep` m, steep segments every
 * `colStep` m), each vertex on a steep face is pushed out toward the road by
 * the column profile, and the normals are recomputed. Columns are a function
 * of s only (plus height for the lean), so walls built in separate chunks
 * line up exactly.
 *
 * wallFlute = (s along the track in m, height above the road-side foot in m,
 *              column coordinate u (integer part = column id, fraction =
 *              position across it; 0.5 = crest), (1 - face weight) / 2).
 * Meshes without the attribute read w = 1 (> 0.5): "no flute data", and the
 * materials fall back to world-space shading.
 */
import { BufferGeometry, Float32BufferAttribute } from 'three';

export interface FluteOptions {
  /** Per wall seed (column widths, depths and lean differ per seed). */
  seed?: number;
  /** Mean column width in metres (default 4.5). Widths vary about ±50 %. */
  period?: number;
  /** Width variation, 0..0.45 of the period between neighbouring crease jitters (default 0.32). */
  widthJitter?: number;
  /** Bulge of a column out of the wall, metres: [min, max] per column (default [0.45, 1.35]). */
  depth?: [number, number];
  /** Horizontal drift of the columns per metre of height (default 0.07): a slight lean. */
  lean?: number;
  /** Slow sideways wobble of the columns with height, metres (default 0.7). */
  wobble?: number;
  /** Bulges grow over this height above the foot, metres (default 1.6). At the foot they are 35 %. */
  footFade?: number;
  /** Profile softness: 1 = round columns with sharp creases, lower = flatter faces and softer creases (default 0.62). */
  roundness?: number;
  /** Faces flatter than this |normal.y| get no flutes (default 0.8, fully fluted below 0.45). */
  flatY?: number;
  /** Refined row spacing along the track, metres (default 0.5). */
  rowStep?: number;
  /** Refined spacing on steep profile segments, metres (default 2). */
  colStep?: number;
  /** Vertices per profile row. Inferred from extrude's index when omitted. */
  cols?: number;
}

/** Ready-made settings per track. */
export const FLUTE_GLACIER: FluteOptions = { period: 5, depth: [0.9, 2.0], lean: 0.04, wobble: 0.6, roundness: 0.8 };
export const FLUTE_CANYON: FluteOptions = { period: 9.5, depth: [1.1, 3.4], lean: 0.08, wobble: 1.4, roundness: 0.55, widthJitter: 0.4 };

function hash(a: number, b: number): number {
  const x = Math.sin(a * 127.1 + b * 311.7) * 43758.5453;
  return x - Math.floor(x);
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Crease position k along the wall (global in s, so chunks line up). */
function crease(k: number, P: number, jit: number, seed: number): number {
  return (k + (hash(k, seed) - 0.5) * 2 * jit) * P;
}

/** Column coordinate u (id + fraction) at an effective along-wall position. */
export function fluteU(sEff: number, o: Required<Pick<FluteOptions, 'period' | 'widthJitter' | 'seed'>>): number {
  const P = o.period;
  let k = Math.floor(sEff / P);
  // creases move by less than half a period, so the right cell is k-1, k or k+1
  if (sEff < crease(k, P, o.widthJitter, o.seed)) k -= 1;
  else if (sEff >= crease(k + 1, P, o.widthJitter, o.seed)) k += 1;
  const a = crease(k, P, o.widthJitter, o.seed), b = crease(k + 1, P, o.widthJitter, o.seed);
  return k + (sEff - a) / Math.max(1e-3, b - a);
}

/**
 * Reshape an extruded wall strip into fluted columns. Returns a new geometry
 * (the input is left as it was: dispose it if you no longer need it).
 */
export function fluteWall(src: BufferGeometry, opts: FluteOptions = {}): BufferGeometry {
  const o = {
    seed: opts.seed ?? 1, period: opts.period ?? 4.5, widthJitter: Math.min(0.45, opts.widthJitter ?? 0.32),
    depth: opts.depth ?? [0.45, 1.35], lean: opts.lean ?? 0.07, wobble: opts.wobble ?? 0.7, footFade: opts.footFade ?? 1.6,
    roundness: opts.roundness ?? 0.62, flatY: opts.flatY ?? 0.8, rowStep: opts.rowStep ?? 0.5, colStep: opts.colStep ?? 2,
  };
  const P0 = src.getAttribute('position');
  const C0 = src.getAttribute('color');
  const U0 = src.getAttribute('uv');
  const idx = src.getIndex();
  if (!P0 || !U0) return src.clone();
  const cols = opts.cols ?? (idx && idx.count >= 3 ? idx.getX(2) : 2);
  const rows = Math.floor(P0.count / cols);
  if (cols < 2 || rows < 2) return src.clone();

  // ---- refine the grid: extra rows along s, extra columns on steep segments ----
  const colT: { c: number; t: number }[] = []; // source column c, fraction t toward c + 1
  for (let c = 0; c < cols - 1; c++) {
    // steepness of this segment from the first row (the profile shape is the same along the strip)
    let dh = 0;
    for (const r of [0, rows >> 1, rows - 1]) {
      const a = r * cols + c, b = a + 1;
      dh = Math.max(dh, Math.abs(P0.getY(b) - P0.getY(a)));
    }
    const n = Math.max(1, Math.ceil(dh / o.colStep));
    for (let j = 0; j < n; j++) colT.push({ c, t: j / n });
  }
  colT.push({ c: cols - 2, t: 1 });
  const rowT: { r: number; t: number }[] = [];
  for (let r = 0; r < rows - 1; r++) {
    const ds = Math.abs(U0.getY((r + 1) * cols) - U0.getY(r * cols)) * 4;
    const n = Math.max(1, Math.ceil(ds / o.rowStep - 1e-6));
    for (let j = 0; j < n; j++) rowT.push({ r, t: j / n });
  }
  rowT.push({ r: rows - 2, t: 1 });
  const R = rowT.length, K = colT.length, N = R * K;
  const pos = new Float32Array(N * 3), col = new Float32Array(N * 3), uv = new Float32Array(N * 2);
  const bil = (attr: typeof P0, item: number, r: number, rt: number, c: number, ct: number) => {
    const i00 = r * cols + c, i01 = i00 + 1, i10 = i00 + cols, i11 = i10 + 1;
    const a = attr.getComponent(i00, item) * (1 - ct) + attr.getComponent(i01, item) * ct;
    const b = attr.getComponent(i10, item) * (1 - ct) + attr.getComponent(i11, item) * ct;
    return a * (1 - rt) + b * rt;
  };
  for (let i = 0; i < R; i++) {
    const { r, t: rt } = rowT[i]!;
    for (let j = 0; j < K; j++) {
      const { c, t: ct } = colT[j]!;
      const v = i * K + j;
      for (let k = 0; k < 3; k++) pos[v * 3 + k] = bil(P0, k, r, rt, c, ct);
      if (C0) for (let k = 0; k < 3; k++) col[v * 3 + k] = bil(C0, k, r, rt, c, ct);
      else col.fill(1, v * 3, v * 3 + 3);
      for (let k = 0; k < 2; k++) uv[v * 2 + k] = bil(U0, k, r, rt, c, ct);
    }
  }
  const index: number[] = [];
  for (let i = 0; i < R - 1; i++) {
    for (let j = 0; j < K - 1; j++) {
      const a = i * K + j, b = a + 1, d = a + K, e = d + 1;
      index.push(a, b, d, b, e, d);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new Float32BufferAttribute(col, 3));
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  g.setIndex(index);
  g.computeVertexNormals();
  const nrm = g.getAttribute('normal');

  // ---- displace: columns bulge out of the wall toward the road ----
  const flute = new Float32Array(N * 4);
  const out = new Float32Array(N * 3);
  const uo = { period: o.period, widthJitter: o.widthJitter, seed: o.seed };
  const wp = hash(o.seed, 9.1) * 6.28;
  for (let i = 0; i < R; i++) {
    // the road-side foot of this row: the vertex nearest the track centre
    let foot = 0, best = Infinity;
    for (let j = 0; j < K; j++) {
      const l = Math.abs(uv[(i * K + j) * 2]!);
      if (l < best) { best = l; foot = j; }
    }
    const footY = pos[(i * K + foot) * 3 + 1]!;
    // toward the road (horizontal): from the row's outermost vertex to its foot
    let far = 0, fl = -1;
    for (let j = 0; j < K; j++) {
      const l = Math.abs(uv[(i * K + j) * 2]!);
      if (l > fl) { fl = l; far = j; }
    }
    const fx = pos[(i * K + foot) * 3]! - pos[(i * K + far) * 3]!, fz = pos[(i * K + foot) * 3 + 2]! - pos[(i * K + far) * 3 + 2]!;
    for (let j = 0; j < K; j++) {
      const v = i * K + j;
      const s = uv[v * 2 + 1]! * 4;
      const h = pos[v * 3 + 1]! - footY;
      const nx = nrm.getX(v), ny = nrm.getY(v), nz = nrm.getZ(v);
      const hl = Math.hypot(nx, nz);
      const w = hl > 1e-4 ? smooth(o.flatY, o.flatY - 0.35, Math.abs(ny)) : 0;
      const sEff = s - h * o.lean + Math.sin(h * 0.13 + wp) * o.wobble + Math.sin(h * 0.31 + wp * 2) * o.wobble * 0.35;
      const u = fluteU(sEff, uo);
      const x = u - Math.floor(u);
      const id = Math.floor(u);
      const rnd = hash(id, o.seed + 3.7);
      // soft rounded column: flat-ish face, soft crease
      const prof = Math.pow(Math.sin(Math.PI * x), o.roundness);
      // each column swells and narrows a little up its height
      const swell = 0.78 + 0.22 * Math.sin(h * (0.09 + 0.05 * rnd) + rnd * 6.28);
      const dep = (o.depth[0] + (o.depth[1] - o.depth[0]) * rnd) * swell * (0.35 + 0.65 * smooth(0, o.footFade, h));
      const d = prof * dep * w;
      // push toward the road whichever way the strip is wound
      const flip = nx * fx + nz * fz < 0 ? -1 : 1;
      const ux = hl > 1e-4 ? (flip * nx) / hl : 0, uz = hl > 1e-4 ? (flip * nz) / hl : 0;
      out[v * 3] = pos[v * 3]! + ux * d;
      out[v * 3 + 1] = pos[v * 3 + 1]!;
      out[v * 3 + 2] = pos[v * 3 + 2]! + uz * d;
      flute[v * 4] = s;
      flute[v * 4 + 1] = h;
      flute[v * 4 + 2] = u;
      flute[v * 4 + 3] = (1 - w) * 0.5;
    }
  }
  g.setAttribute('position', new Float32BufferAttribute(out, 3));
  g.setAttribute('wallFlute', new Float32BufferAttribute(flute, 4));
  g.computeVertexNormals();
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}
