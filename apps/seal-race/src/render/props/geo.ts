/**
 * Geometry toolkit for the procedural props: smooth superellipsoid blobs,
 * value noise, vertex painting, welding and merging. Every helper returns a
 * BufferGeometry with the same attribute set (position, normal, color) so the
 * parts of one prop can be merged into a single draw call.
 */
import {
  BufferGeometry, Color, ExtrudeGeometry, Float32BufferAttribute, Shape, Vector2, Vector3,
} from 'three';
import { mergeGeometries, mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

// ------------------------------------------------------------------ noise

function hash3(x: number, y: number, z: number): number {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

/** Smooth 3-D value noise in [-1, 1]. */
export function noise3(x: number, y: number, z: number): number {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf), w = zf * zf * (3 - 2 * zf);
  let r = 0;
  for (let dz = 0; dz < 2; dz++) for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
    const wt = (dx ? u : 1 - u) * (dy ? v : 1 - v) * (dz ? w : 1 - w);
    r += wt * hash3(xi + dx, yi + dy, zi + dz);
  }
  return r * 2 - 1;
}

/** Fractal noise, 3 octaves, roughly [-1, 1]. */
export function fbm(x: number, y: number, z: number, oct = 3): number {
  let a = 0.5, f = 1, s = 0;
  for (let i = 0; i < oct; i++) { s += a * noise3(x * f, y * f, z * f); f *= 2.03; a *= 0.5; }
  return s / (1 - Math.pow(0.5, oct));
}

/** Deterministic random in [0, 1) from a seed. */
export function rand(seed: number, k = 0): number {
  return hash3(Math.floor(seed * 7919) + k * 131, k * 17 + 3, 911);
}

// ------------------------------------------------------------------ attributes

/** Give every vertex one colour (or a per-vertex colour function) and drop uv. */
export function paint(g: BufferGeometry, color: string | Color | ((p: Vector3, n: Vector3) => Color)): BufferGeometry {
  const pos = g.getAttribute('position');
  const nor = g.getAttribute('normal');
  const arr = new Float32Array(pos.count * 3);
  const p = new Vector3(), n = new Vector3(0, 1, 0);
  const fixed = typeof color === 'function' ? null : new Color(color);
  for (let i = 0; i < pos.count; i++) {
    let c: Color;
    if (fixed) c = fixed;
    else {
      p.fromBufferAttribute(pos, i);
      if (nor) n.fromBufferAttribute(nor, i);
      c = (color as (p: Vector3, n: Vector3) => Color)(p, n);
    }
    arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b;
  }
  g.setAttribute('color', new Float32BufferAttribute(arr, 3));
  if (g.getAttribute('uv')) g.deleteAttribute('uv');
  if (g.getAttribute('uv1')) g.deleteAttribute('uv1');
  return g;
}

/** Weld coincident vertices (ignoring normals) and recompute smooth normals. */
export function smooth(g: BufferGeometry, tol = 1e-4): BufferGeometry {
  const keep = g.getAttribute('color');
  const bare = new BufferGeometry();
  bare.setAttribute('position', g.getAttribute('position'));
  if (keep) bare.setAttribute('color', keep);
  if (g.index) bare.setIndex(g.index);
  const w = mergeVertices(bare, tol);
  w.computeVertexNormals();
  return w;
}

/** Merge parts into one geometry; mixes of indexed / non-indexed are handled. */
export function merge(parts: BufferGeometry[]): BufferGeometry {
  const clean = parts.map((p) => {
    for (const k of Object.keys(p.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'color') p.deleteAttribute(k);
    if (!p.getAttribute('normal')) p.computeVertexNormals();
    if (!p.getAttribute('color')) paint(p, '#ffffff');
    return p;
  });
  const allIndexed = clean.every((p) => p.index);
  const ok = allIndexed ? clean : clean.map((p) => (p.index ? p.toNonIndexed() : p));
  const m = mergeGeometries(ok);
  if (!m) throw new Error('prop merge failed');
  m.computeBoundingSphere();
  m.computeBoundingBox();
  return m;
}

export function tris(g: BufferGeometry): number {
  return g.index ? g.index.count / 3 : g.getAttribute('position').count / 3;
}

// ------------------------------------------------------------------ shapes

const sgnPow = (v: number, e: number) => Math.sign(v) * Math.pow(Math.abs(v), e);

export interface BlobOpts {
  /** Horizontal squareness: 1 = round, 0.2 = boxy with soft corners. */
  eH?: number;
  /** Vertical squareness. */
  eV?: number;
  seg?: number;
  rings?: number;
  /** Lower latitude limit in radians (-PI/2 = full blob, 0 = top half only). */
  latMin?: number;
}

/**
 * Superellipsoid centred at the origin with half extents (rx, ry, rz).
 * Indexed, smooth. Use eH/eV ~0.3 for chunky bevelled ice or stone blocks.
 */
export function blob(rx: number, ry: number, rz: number, o: BlobOpts = {}): BufferGeometry {
  const eH = o.eH ?? 1, eV = o.eV ?? 1, seg = o.seg ?? 20, rings = o.rings ?? 12;
  const latMin = o.latMin ?? -Math.PI / 2;
  const pos: number[] = [];
  const idx: number[] = [];
  for (let j = 0; j <= rings; j++) {
    const th = latMin + (Math.PI / 2 - latMin) * (j / rings);
    const ct = sgnPow(Math.cos(th), eV), st = sgnPow(Math.sin(th), eV);
    for (let i = 0; i <= seg; i++) {
      const ph = -Math.PI + (2 * Math.PI * i) / seg;
      pos.push(rx * ct * sgnPow(Math.cos(ph), eH), ry * st, rz * ct * sgnPow(Math.sin(ph), eH));
    }
  }
  const row = seg + 1;
  for (let j = 0; j < rings; j++) for (let i = 0; i < seg; i++) {
    const a = j * row + i, b = a + 1, c = a + row, d = c + 1;
    idx.push(a, c, b, b, c, d);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return smooth(g);
}

/** Displace every vertex by fn(p) along its normal, then re-smooth. */
export function displace(g: BufferGeometry, fn: (p: Vector3, n: Vector3) => number): BufferGeometry {
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  const pos = g.getAttribute('position'), nor = g.getAttribute('normal');
  const p = new Vector3(), n = new Vector3();
  for (let i = 0; i < pos.count; i++) {
    p.fromBufferAttribute(pos, i); n.fromBufferAttribute(nor, i);
    const d = fn(p, n);
    pos.setXYZ(i, p.x + n.x * d, p.y + n.y * d, p.z + n.z * d);
  }
  pos.needsUpdate = true;
  g.computeVertexNormals();
  return g;
}

/** Move vertices with an arbitrary function (positions only), then renormal. */
export function warp(g: BufferGeometry, fn: (p: Vector3) => void, renormal = true): BufferGeometry {
  const pos = g.getAttribute('position');
  const p = new Vector3();
  for (let i = 0; i < pos.count; i++) {
    p.fromBufferAttribute(pos, i);
    fn(p);
    pos.setXYZ(i, p.x, p.y, p.z);
  }
  pos.needsUpdate = true;
  if (renormal) g.computeVertexNormals();
  return g;
}

/**
 * Rounded snow cap that drapes over a box top of half size (hx, hz): a flat
 * underside, a soft pillowy top and lumpy drips hanging over the edges.
 */
export function snowCap(hx: number, hz: number, thick: number, seed = 1, drip = 0.6, seg = 28): BufferGeometry {
  const g = blob(hx * 1.06, thick, hz * 1.06, { eH: 0.32, eV: 0.55, seg, rings: 10 });
  return smooth(warp(g, (p) => {
    const edge = Math.max(Math.abs(p.x) / (hx * 1.06), Math.abs(p.z) / (hz * 1.06));
    const lump = fbm(p.x * 2.2 + seed, p.z * 2.2, seed * 1.7);
    if (p.y < 0) {
      // underside: flat, but the rim droops over the edges in lumps
      const rim = Math.pow(Math.max(0, edge - 0.6) / 0.4, 2);
      p.y = p.y * 0.2 - rim * thick * drip * (0.6 + 0.8 * Math.max(0, lump + 0.3));
    } else {
      p.y *= 1 + lump * 0.25;
    }
    const k = 1 + lump * 0.04;
    p.x *= k; p.z *= k;
  }));
}

/**
 * Surface of revolution around +Y from (radius, y) points: the profile runs
 * from the bottom pole to the top. Smooth, indexed.
 */
export function lathe(points: [number, number][], seg = 24): BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  for (let j = 0; j < points.length; j++) {
    const [r, y] = points[j]!;
    for (let i = 0; i <= seg; i++) {
      const a = (i / seg) * Math.PI * 2;
      pos.push(Math.sin(a) * r, y, Math.cos(a) * r);
    }
  }
  const row = seg + 1;
  for (let j = 0; j < points.length - 1; j++) for (let i = 0; i < seg; i++) {
    const a = j * row + i, b = a + 1, c = a + row, d = c + 1;
    idx.push(a, b, c, b, d, c);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return smooth(g);
}

/** Smooth a polyline profile with Chaikin corner cutting. */
export function chaikin(pts: [number, number][], iters = 2): [number, number][] {
  let p = pts;
  for (let k = 0; k < iters; k++) {
    const out: [number, number][] = [p[0]!];
    for (let i = 0; i < p.length - 1; i++) {
      const a = p[i]!, b = p[i + 1]!;
      out.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25], [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
    }
    out.push(p[p.length - 1]!);
    p = out;
  }
  return p;
}

/**
 * A grid surface over (u, v) in [0,1]^2 mapped by fn to 3-D points.
 * Closed in u when wrapU is set.
 */
export function grid(nu: number, nv: number, fn: (u: number, v: number, out: Vector3) => void, wrapU = false): BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  const p = new Vector3();
  for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) {
    fn(i / nu, j / nv, p);
    pos.push(p.x, p.y, p.z);
  }
  const row = nu + 1;
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
    const a = j * row + i, b = a + 1, c = a + row, d = c + 1;
    idx.push(a, c, b, b, c, d);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return wrapU ? smooth(g) : (g.computeVertexNormals(), g);
}

/** Tapered tube along a 3-D polyline (rope, branch, icicle). */
export function tube(path: Vector3[], radius: (t: number) => number, seg = 6): BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  const up = new Vector3(0, 1, 0);
  const t = new Vector3(), n = new Vector3(), b = new Vector3();
  for (let j = 0; j < path.length; j++) {
    const a = path[Math.max(0, j - 1)]!, c = path[Math.min(path.length - 1, j + 1)]!;
    t.subVectors(c, a).normalize();
    n.crossVectors(t, Math.abs(t.y) > 0.9 ? new Vector3(1, 0, 0) : up).normalize();
    b.crossVectors(t, n).normalize();
    const r = radius(j / (path.length - 1));
    for (let i = 0; i <= seg; i++) {
      const ang = (i / seg) * Math.PI * 2;
      const q = path[j]!;
      pos.push(q.x + (n.x * Math.cos(ang) + b.x * Math.sin(ang)) * r, q.y + (n.y * Math.cos(ang) + b.y * Math.sin(ang)) * r, q.z + (n.z * Math.cos(ang) + b.z * Math.sin(ang)) * r);
    }
  }
  const row = seg + 1;
  for (let j = 0; j < path.length - 1; j++) for (let i = 0; i < seg; i++) {
    const a = j * row + i, bb = a + 1, c = a + row, d = c + 1;
    idx.push(a, bb, c, bb, d, c);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return smooth(g);
}

/** A pointed icicle hanging down from the origin, length L. */
export function icicle(L: number, r: number, seed: number, seg = 6): BufferGeometry {
  const pts: [number, number][] = [];
  const n = 7;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    // tip at the bottom; little bulges along the length
    const rr = r * Math.pow(t, 0.8) * (1 + 0.18 * Math.sin(t * 9 + seed * 5));
    pts.push([i === 0 ? 0 : rr, -L + t * L]);
  }
  pts.push([0, 0.02]);
  const g = lathe(pts, seg);
  return warp(g, (p) => { const k = (p.y / -L); p.x += Math.sin(seed * 3.1) * k * k * r * 0.6; });
}

/** Rotation helper: apply translation/rotation/scale to a geometry in place. */
export function place(g: BufferGeometry, pos: [number, number, number], rot: [number, number, number] = [0, 0, 0], scale: [number, number, number] = [1, 1, 1]): BufferGeometry {
  g.scale(...scale);
  g.rotateX(rot[0]); g.rotateY(rot[1]); g.rotateZ(rot[2]);
  g.translate(...pos);
  return g;
}

/** Point on a quadratic sag curve between a and b (rope, bunting). */
export function sag(a: Vector3, b: Vector3, t: number, drop: number, out = new Vector3()): Vector3 {
  out.lerpVectors(a, b, t);
  out.y -= Math.sin(t * Math.PI) * drop;
  return out;
}

export const v2 = (x: number, y: number) => new Vector2(x, y);
export const C = (h: string) => new Color(h);
/** Linear mix of two colours. */
export const mix = (a: Color, b: Color, t: number) => a.clone().lerp(b, Math.min(1, Math.max(0, t)));

/**
 * Rounded (bevelled) box with even tessellation on every face, so it can be
 * bent or displaced. Half extents (hx, hy, hz), corner radius r.
 */
export function rbox(hx: number, hy: number, hz: number, r: number, nx = 6, ny = 4, nz = 4, bevelRows = 2): BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  const ix = hx - r, iy = hy - r, iz = hz - r;
  const p = new Vector3(), q = new Vector3();
  // the six faces of a unit cube, each a grid
  const faces: [Vector3, Vector3, Vector3, number, number][] = [
    [new Vector3(1, 0, 0), new Vector3(0, 0, -1), new Vector3(0, 1, 0), nz, ny],
    [new Vector3(-1, 0, 0), new Vector3(0, 0, 1), new Vector3(0, 1, 0), nz, ny],
    [new Vector3(0, 1, 0), new Vector3(1, 0, 0), new Vector3(0, 0, -1), nx, nz],
    [new Vector3(0, -1, 0), new Vector3(1, 0, 0), new Vector3(0, 0, 1), nx, nz],
    [new Vector3(0, 0, 1), new Vector3(1, 0, 0), new Vector3(0, 1, 0), nx, ny],
    [new Vector3(0, 0, -1), new Vector3(-1, 0, 0), new Vector3(0, 1, 0), nx, ny],
  ];
  // extra rows inside the rounded band so the bevel is smooth
  const ticks = (n: number, h: number) => {
    const f = Math.min(0.95, r / Math.max(1e-4, h));
    const t: number[] = [];
    for (let i = 0; i <= n; i++) t.push(-1 + (2 * i) / n);
    for (let b = 1; b <= bevelRows; b++) { const k = b / bevelRows; t.push(-(1 - f * k), 1 - f * k); }
    return [...new Set(t.map((x) => Math.round(x * 1e5) / 1e5))].sort((a, b) => a - b);
  };
  const ext = (axis: Vector3) => Math.abs(axis.x) * hx + Math.abs(axis.y) * hy + Math.abs(axis.z) * hz;
  for (const [nrm, u, v, nu, nv] of faces) {
    const tu = ticks(nu, ext(u)), tv = ticks(nv, ext(v));
    const base = pos.length / 3;
    for (const b of tv) for (const a of tu) {
      p.copy(nrm).addScaledVector(u, a).addScaledVector(v, b); // on the unit cube
      p.set(p.x * hx, p.y * hy, p.z * hz);
      q.set(Math.max(-ix, Math.min(ix, p.x)), Math.max(-iy, Math.min(iy, p.y)), Math.max(-iz, Math.min(iz, p.z)));
      const d = p.clone().sub(q);
      if (d.lengthSq() > 1e-10) d.setLength(r);
      pos.push(q.x + d.x, q.y + d.y, q.z + d.z);
    }
    const row = tu.length;
    for (let j = 0; j < tv.length - 1; j++) for (let i = 0; i < tu.length - 1; i++) {
      const a = base + j * row + i, b2 = a + 1, c = a + row, d = c + 1;
      idx.push(a, b2, c, b2, d, c);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return smooth(g, 1e-5);
}

/** Bend a geometry laid along X onto an elliptical arc: x -> angle, y -> radial. */
export function bendArc(g: BufferGeometry, len: number, a0: number, a1: number, rx: number, ry: number): BufferGeometry {
  return warp(g, (p) => {
    const a = a0 + ((p.x + len / 2) / len) * (a1 - a0);
    const ex = Math.cos(a), ey = Math.sin(a);
    // outward normal of the ellipse at a
    const nx = ex / rx, ny = ey / ry;
    const nl = Math.hypot(nx, ny);
    const y = p.y;
    p.x = ex * rx + (nx / nl) * y;
    p.y = ey * ry + (ny / nl) * y;
  });
}

/**
 * Solid kicker / ramp: the side profile y = top(t) over t in [0, 1] (z from
 * -halfLen to +halfLen), extruded across X (half width hw) with rounded
 * bevels. Rises toward +Z.
 */
export function kicker(hw: number, halfLen: number, top: (t: number) => number, bevel = 0.12, steps = 28): BufferGeometry {
  const sh = new Shape();
  sh.moveTo(-halfLen, 0);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    sh.lineTo(-halfLen + t * 2 * halfLen, Math.max(0.001, top(t)));
  }
  sh.lineTo(halfLen, 0);
  sh.closePath();
  const depth = Math.max(0.01, 2 * hw - 2 * bevel);
  const g = new ExtrudeGeometry(sh, { depth, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel * 0.8, bevelSegments: 4, curveSegments: 4, steps: 2 });
  g.translate(0, 0, -depth / 2);
  g.rotateY(-Math.PI / 2);
  // the bevel pushes the base below 0: sit it on the ground
  g.computeBoundingBox();
  g.translate(0, -g.boundingBox!.min.y, 0);
  g.deleteAttribute('uv');
  return smooth(g, 1e-4);
}
