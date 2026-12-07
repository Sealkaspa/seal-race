/**
 * Ice Canyon props. Model space as everywhere:
 * +Y up, +Z travel, origin on the ground (hanging icicles: origin at the
 * attachment line, hanging down).
 */
import { ConeGeometry, CylinderGeometry, Float32BufferAttribute, PlaneGeometry, RingGeometry, TorusGeometry, Vector3 } from 'three';
import type { BufferGeometry } from 'three';
import { MAT } from '../look/materials';
import { C, blob, displace, fbm, grid, icicle, kicker, lathe, merge, mix, noise3, paint, rand, rbox, snowCap, tube, warp } from './geo';
import { propMaterial } from './materials';
import type { PropPart } from './types';

const snowPaint = (g: BufferGeometry) => paint(g, (_p, n) => mix(C('#e8f0fb'), C('#ffffff'), n.y * 0.5 + 0.5));
const icePaint = (g: BufferGeometry, h = 3, lo = '#3f8fc4', hi = '#93cdea') => paint(g, (p) => mix(C(lo), C(hi), h > 0 ? p.y / h : 0.75 + p.y * 0.2));

/** Tall cracked ice pillar with glowing teal cracks. 3.2 m. */
export function icePillar(): PropPart[] {
  const H = 3.2;
  const g = grid(28, 14, (u, v, out) => {
    const th = u * Math.PI * 2;
    // seven soft facets, slightly twisted and tapered, chipped top
    const facet = Math.cos(((th * 7) / (Math.PI * 2) % 1 - 0.5) * (Math.PI * 2 / 7));
    const r = 0.5 * (0.88 + 0.12 * facet) * (1 - v * 0.08) * (1 + fbm(Math.cos(th) * 2, v * 4, Math.sin(th) * 2) * 0.05);
    out.set(Math.cos(th + v * 0.2) * r, v * H, Math.sin(th + v * 0.2) * r);
  }, true);
  const top = blob(0.47, 0.08, 0.47, { seg: 20, rings: 5, latMin: 0, eH: 0.8 }); top.translate(0, H, 0);
  const base = blob(0.75, 0.16, 0.75, { seg: 20, rings: 5, latMin: -0.2 });
  displace(base, (p) => fbm(p.x * 3, 0, p.z * 3) * 0.05);
  return [
    { name: 'ice', geometry: merge([icePaint(g, H), icePaint(top)]), material: propMaterial('iceGlow') },
    { name: 'snow', geometry: snowPaint(base), material: propMaterial('snow') },
  ];
}

/** Ice boulder with pale facet lines, a fat snow cap and two snowy chunks. */
export function iceBoulder(): PropPart[] {
  const main = blob(0.85, 0.85, 0.75, { eH: 0.7, eV: 0.85, seg: 28, rings: 14 });
  displace(main, (p) => fbm(p.x * 1.4, p.y * 1.4, p.z * 1.4) * 0.09);
  main.translate(0, 0.8, 0);
  const chunks: BufferGeometry[] = [];
  const caps: BufferGeometry[] = [];
  for (const [x, z, s] of [[-0.85, 0.55, 0.38], [0.9, 0.5, 0.32]] as const) {
    const c = blob(s, s * 0.75, s, { eH: 0.6, seg: 14, rings: 8 });
    displace(c, (p) => fbm(p.x * 3, p.y * 3, p.z * 3) * 0.04);
    c.translate(x, s * 0.6, z);
    chunks.push(icePaint(c, 1));
    const cap = snowCap(s * 0.8, s * 0.8, s * 0.3, x, 0.8, 16); cap.translate(x, s * 1.2, z);
    caps.push(snowPaint(cap));
  }
  // a thick dome that hugs the top and runs down the sides in lumpy drips
  const top = blob(0.8, 0.4, 0.71, { seg: 28, rings: 12, latMin: -0.9 });
  warp(top, (p) => {
    const l = fbm(p.x * 3 + 3, 0, p.z * 3);
    const r2 = (p.x / 0.8) ** 2 + (p.z / 0.71) ** 2;
    p.y -= r2 * 0.22;
    if (p.y < 0) p.y *= 0.9 + Math.max(0, l + 0.1) * 2.2; else p.y *= 0.95 + l * 0.3;
  });
  top.translate(0, 1.5, 0);
  return [
    { name: 'ice', geometry: merge([icePaint(main, 1.5), ...chunks]), material: propMaterial('iceCells') },
    { name: 'snow', geometry: merge([snowPaint(top), ...caps]), material: propMaterial('snow') },
  ];
}

/** Ice slide: a block that curls up into a snowy ramp, teal seams on the side. Rises toward +Z. */
export function iceRamp(): PropPart[] {
  // an ice block whose top curls up into a slide, a snow layer on the run, teal seams on the sides
  const L = 1.8, W = 0.85, H = 1.05;
  const top = (t: number) => {
    if (t < 0.12) return 0.22;
    if (t < 0.88) { const k = (t - 0.12) / 0.76; return 0.22 + (H - 0.22) * (k * k * (3 - 2 * k)); }
    return H - ((t - 0.88) / 0.12) ** 2 * 0.06;
  };
  const ice = kicker(W, L, top, 0.12, 36);
  displace(ice, (p) => fbm(p.x * 1.5, p.y * 1.5, p.z * 1.5) * 0.03);
  icePaint(ice, 1.2);
  const snow = grid(30, 10, (u, v, out) => {
    const x = (v - 0.5) * 2 * (W + 0.04);
    const edge = 1 - Math.pow(Math.abs(v - 0.5) * 2, 6);
    const t = Math.min(0.985, Math.max(0.015, u));
    out.set(x, top(t) + 0.02 + 0.12 * edge + fbm(x * 2, 0, u * 5) * 0.02 - (1 - edge) * 0.08, -L + t * 2 * L);
  });
  return [
    { name: 'ice', geometry: ice, material: propMaterial('iceGlow') },
    { name: 'snow', geometry: snowPaint(snow), material: propMaterial('snow') },
  ];
}

/** Hanging icicle cluster under a snowy ice ledge, 3 m wide; origin at the top, hanging down. */
export function icicles(): PropPart[] {
  const ledge = rbox(1.55, 0.1, 0.26, 0.08, 12, 1, 2);
  displace(ledge, (p) => fbm(p.x * 2, p.y, p.z * 2) * 0.03);
  ledge.translate(0, -0.14, 0);
  const ics: BufferGeometry[] = [];
  for (let k = 0; k < 22; k++) {
    const x = -1.45 + (k / 21) * 2.9 + (rand(k, 1) - 0.5) * 0.12;
    const big = Math.exp(-(((x - 0.25) / 0.6) ** 2));
    const L = 0.35 + rand(k, 2) * 0.7 + big * 1.6;
    const ic = icicle(L, 0.09 + rand(k, 3) * 0.07 + big * 0.07, k, 6);
    ic.translate(x, -0.24, (rand(k, 4) - 0.5) * 0.3);
    ics.push(icePaint(ic, 0));
  }
  const cap = snowCap(1.58, 0.3, 0.08, 1.9, 0.9, 30);
  cap.translate(0, 0.02, 0);
  return [
    { name: 'ice', geometry: merge([icePaint(ledge, 0), ...ics]), material: propMaterial('ice') },
    { name: 'snow', geometry: snowPaint(cap), material: propMaterial('snow') },
  ];
}

/**
 * The Ice Canyon 'icicle' obstacle (graphics pass: the big icicle lying in the lane read as a collapsed seal).
 * Now a clear upright shape on the same footprint (about 2 m along X, 1 m across, the lane's width): a low snow
 * mound with a crown of sharp ice shards standing out of it, the tallest 0.85 m (hopClear's top follows).
 */
export function icicleFallen(): PropPart[] {
  const mound = blob(1.05, 0.3, 0.55, { eH: 0.7, seg: 16, rings: 8, latMin: 0 });
  const shards: BufferGeometry[] = [];
  const spec: [number, number, number, number, number][] = [
    // x, z, height, radius, lean
    [-0.15, 0.02, 0.85, 0.17, 0.05], [0.35, -0.12, 0.7, 0.14, -0.22], [-0.55, 0.12, 0.62, 0.13, 0.25],
    [0.72, 0.15, 0.5, 0.11, -0.35], [-0.85, -0.14, 0.42, 0.1, 0.4], [0.1, 0.3, 0.48, 0.1, 0.18], [0.05, -0.32, 0.45, 0.1, -0.2],
  ];
  spec.forEach(([x, z, h, r, lean], i) => {
    // a six-sided shard with a sharp point
    const c = lathe([[0, -0.1], [r, -0.08], [r * 0.92, h * 0.62], [0, h]], 6);
    c.rotateY(i * 0.7);
    c.rotateZ(lean);
    c.rotateX((rand(i, 7) - 0.5) * 0.35);
    c.translate(x, 0.1, z);
    shards.push(c);
  });
  return [
    { name: 'ice', geometry: merge(shards.map((g) => icePaint(g, 0.25))), material: propMaterial('ice') },
    { name: 'snow', geometry: snowPaint(mound), material: propMaterial('snow') },
  ];
}

/** Glowing teal crystal cluster. */
export function crystalCluster(): PropPart[] {
  const parts: BufferGeometry[] = [];
  const spec: [number, number, number, number, number][] = [
    // x, z, height, radius, tilt
    [0, 0, 1.5, 0.2, 0], [0.32, 0.08, 0.9, 0.14, -0.45], [-0.3, 0.05, 0.75, 0.13, 0.5], [0.15, 0.3, 0.45, 0.09, -0.3],
    [-0.12, 0.32, 0.38, 0.08, 0.35], [0.45, -0.1, 0.4, 0.09, -0.8], [-0.45, -0.12, 0.42, 0.09, 0.85],
  ];
  spec.forEach(([x, z, h, r, tilt], i) => {
    const c = lathe([[0, -0.05], [r, 0], [r, h * 0.72], [0, h]], 6);
    c.rotateY(i * 0.4);
    c.rotateZ(tilt);
    c.rotateX((rand(i, 1) - 0.5) * 0.3);
    c.translate(x, 0, z);
    parts.push(paint(c.index ? c.toNonIndexed() : c, (p) => mix(C('#0f8f84'), C('#58e3d2'), Math.min(1, p.y / 1.4))));
  });
  const halo = new CylinderGeometry(0.42, 0.55, 0.02, 20); halo.translate(0, 0.01, 0);
  return [
    { name: 'crystal', geometry: merge(parts), material: propMaterial('crystal') },
    { name: 'glow', geometry: paint(halo, '#ffffff'), material: propMaterial('glowSoft') },
  ];
}

/** Cracked glowing ice wall panel: stacked chunky blocks with teal seams. 3 x 3 m, front +Z. */
export function iceWallPanel(): PropPart[] {
  const blocks: BufferGeometry[] = [];
  const rows = [[1.0, 0.8, 1.2], [0.9, 1.2, 0.9], [1.3, 0.7, 1.0]];
  let y = 0;
  rows.forEach((row, j) => {
    const h = 0.95 + rand(j, 9) * 0.15;
    let x = -1.5;
    const tot = row.reduce((a, b) => a + b, 0);
    row.forEach((w0, i) => {
      const w = (w0 / tot) * 3;
      const b = rbox(w / 2 - 0.03, h / 2 - 0.03, 0.4 + rand(i + j * 3, 2) * 0.1, 0.12, 3, 3, 2);
      displace(b, (p) => fbm(p.x * 2 + i, p.y * 2 + j, p.z * 2) * 0.05);
      b.rotateZ((rand(i, j) - 0.5) * 0.06);
      b.translate(x + w / 2, y + h / 2, (rand(i, j + 5) - 0.5) * 0.12);
      blocks.push(icePaint(b, 3));
      x += w;
    });
    y += h;
  });
  return [{ name: 'ice', geometry: merge(blocks), material: propMaterial('iceGlow') }];
}

/** Low ice rail: a row of bevelled ice blocks with end posts, 4 m along X. */
export function iceRail(): PropPart[] {
  const parts: BufferGeometry[] = [];
  for (let i = 0; i < 4; i++) {
    const b = rbox(0.48, 0.2, 0.3, 0.08, 2, 1, 1);
    displace(b, (p) => fbm(p.x * 3 + i, p.y * 3, p.z * 3) * 0.02);
    b.translate(-1.5 + i, 0.32, 0);
    parts.push(b);
  }
  for (const s of [-1, 1]) {
    const post = rbox(0.28, 0.32, 0.34, 0.08, 1, 2, 1);
    post.translate(s * 2.1, 0.32, 0);
    parts.push(post);
  }
  const legs = rbox(1.9, 0.08, 0.24, 0.06, 6, 1, 1); legs.translate(0, 0.08, 0); parts.push(legs);
  return [{ name: 'ice', geometry: merge(parts.map((g) => icePaint(g, 0.7))), material: propMaterial('iceCells') }];
}

/** Dive hole: a dark water opening with a glowing teal ring and broken ice bits. Flush with the ground. */
export function diveHole(): PropPart[] {
  const R = 0.95;
  const ring = new TorusGeometry(R, 0.14, 12, 40); ring.rotateX(Math.PI / 2); ring.scale(1, 0.6, 1); ring.translate(0, 0.05, 0);
  // dark water disc just above the snow (the road is solid; the hole is a decal with depth shading)
  const surf = new RingGeometry(0.001, R * 0.97, 40, 6);
  surf.rotateX(-Math.PI / 2);
  surf.translate(0, 0.015, 0);
  paint(surf, (p) => mix(C('#031722'), C('#1b6f8c'), Math.min(1, Math.hypot(p.x, p.z) / R) ** 2));
  const bits: BufferGeometry[] = [];
  for (let k = 0; k < 9; k++) {
    const a = rand(k, 1) * Math.PI * 2;
    const s = 0.05 + rand(k, 2) * 0.06;
    const b = blob(s * 1.3, s * 0.6, s, { eH: 0.5, seg: 8, rings: 4 });
    b.rotateY(a); b.translate(Math.cos(a) * (R + 0.25 + rand(k, 3) * 0.2), s * 0.4, Math.sin(a) * (R + 0.25 + rand(k, 3) * 0.2));
    bits.push(icePaint(b, 0.2));
  }
  return [
    { name: 'ring', geometry: paint(ring, '#7ff0df'), material: propMaterial('crystal') },
    { name: 'water', geometry: surf, material: propMaterial('waterHole') },
    { name: 'bits', geometry: merge(bits), material: propMaterial('ice') },
  ];
}

/**
 * Frozen waterfall: a layered cascade. Three stepped ice ledges with
 * glowing teal seams, frozen falls pouring over each lip in rounded columns,
 * an icicle fringe under every lip, snow on the ledges and a pile at the foot.
 * 3 m wide, about 3.4 m tall, front +Z.
 */
export function frozenWaterfall(): PropPart[] {
  const steps = [{ y: 3.3, z: -0.9, d: 0.7 }, { y: 2.2, z: -0.35, d: 0.6 }, { y: 1.1, z: 0.15, d: 0.55 }];
  const cliff: BufferGeometry[] = [], falls: BufferGeometry[] = [], snow: BufferGeometry[] = [];
  steps.forEach((st, j) => {
    const blk = rbox(1.6 - j * 0.08, st.y / 2, st.d, 0.16, 6, 4, 2);
    displace(blk, (p) => fbm(p.x * 1.3 + j, p.y * 1.3, p.z * 1.3) * 0.08);
    blk.translate(0, st.y / 2, st.z - st.d * 0.4);
    cliff.push(icePaint(blk, 3.4));
    const lipZ = st.z + st.d * 0.6;
    // frozen falls: rounded columns over the lip down to the next ledge / the ground
    const bottom = j < steps.length - 1 ? steps[j + 1]!.y : 0.05;
    const n = 6 - j;
    for (let k = 0; k < n; k++) {
      const x = -1.15 + (k / (n - 1)) * 2.3 + (rand(k, j) - 0.5) * 0.15;
      const pts: Vector3[] = [];
      for (let i = 0; i <= 8; i++) {
        const t = i / 8;
        const bulge = Math.sin(t * Math.PI) * 0.16 + t * 0.12;
        pts.push(new Vector3(x + Math.sin(t * 4 + k) * 0.04, st.y + 0.05 - (st.y + 0.05 - bottom) * t, lipZ + bulge));
      }
      const r0 = 0.15 + rand(k, j + 3) * 0.08;
      falls.push(tube(pts, (t) => r0 * (0.75 + 0.3 * Math.sin(t * 6 + k) ** 2 + t * 0.35), 8));
    }
    // icicle fringe under the lip
    for (let k = 0; k < 12; k++) {
      const ic = icicle(0.25 + rand(k, j + 7) * 0.55, 0.05 + rand(k, j + 8) * 0.04, k + j * 13, 5);
      ic.translate(-1.5 + (k / 11) * 3 + (rand(k, j) - 0.5) * 0.1, st.y - 0.02, lipZ - 0.05 + rand(k, j + 9) * 0.12);
      falls.push(ic);
    }
    const cap = snowCap(1.62 - j * 0.08, st.d * 0.55, 0.14, j * 2.7, 1.0, 22);
    cap.translate(0, st.y + 0.06, st.z - st.d * 0.55);
    snow.push(snowPaint(cap));
  });
  const pile = blob(1.8, 0.4, 0.75, { seg: 26, rings: 8, latMin: -0.1 });
  displace(pile, (p) => fbm(p.x * 2, 0, p.z * 2) * 0.1);
  pile.translate(0, 0, 0.95);
  snow.push(snowPaint(pile));
  return [
    { name: 'cliff', geometry: merge(cliff), material: propMaterial('iceGlow') },
    { name: 'falls', geometry: merge(falls.map((g) => icePaint(g, 3.4, '#9fd6ef', '#e2f6fd'))), material: propMaterial('ice') },
    { name: 'snow', geometry: merge(snow), material: propMaterial('snow') },
  ];
}

/** Snow drift on an ice block, 2.4 x 1.6 m. */
export function snowDrift(): PropPart[] {
  const block = rbox(1.2, 0.3, 0.8, 0.12, 4, 1, 3); block.translate(0, 0.3, 0);
  const drift = grid(24, 16, (u, v, out) => {
    const x = (u - 0.5) * 2.5, z = (v - 0.5) * 1.7;
    const edge = Math.min(1, (1.25 - Math.abs(x)) / 0.3) * Math.min(1, (0.85 - Math.abs(z)) / 0.25);
    const dune = 0.18 + 0.22 * Math.max(0, Math.sin(u * Math.PI * 1.1 + 0.3)) + 0.12 * Math.cos(v * Math.PI * 2 + u * 3) * 0.5;
    out.set(x, 0.6 + Math.max(0, edge) * dune - (1 - Math.max(0, edge)) * 0.05, z);
  });
  return [
    { name: 'ice', geometry: icePaint(block, 0.6), material: propMaterial('iceCells') },
    { name: 'snow', geometry: snowPaint(drift), material: propMaterial('snow') },
  ];
}

/** Teal banner on a teal pole with gold finials; the cloth sways. 2.6 m. */
export function bannerPole(): PropPart[] {
  const pole = new CylinderGeometry(0.045, 0.05, 2.5, 10); pole.translate(0, 1.25, 0);
  const foot = lathe([[0, 0], [0.16, 0], [0.17, 0.06], [0.1, 0.12], [0.06, 0.2], [0, 0.2]], 8);
  const bar = new CylinderGeometry(0.035, 0.035, 0.9, 8); bar.rotateZ(Math.PI / 2); bar.translate(0, 2.32, 0.0);
  const gold: BufferGeometry[] = [];
  for (const [x, y, rot] of [[0, 2.58, 0], [-0.5, 2.32, Math.PI / 2], [0.5, 2.32, -Math.PI / 2]] as const) {
    const sp = new ConeGeometry(0.06, 0.22, 8); sp.rotateZ(rot); sp.translate(x, y, 0);
    const knob = new TorusGeometry(0.05, 0.018, 6, 10); knob.rotateZ(rot); knob.translate(x * 0.9, y - (rot === 0 ? 0.12 : 0), 0);
    gold.push(paint(sp, '#f3c766'), paint(knob, '#e9b64e'));
  }
  const ring = new TorusGeometry(0.17, 0.025, 6, 16); ring.rotateX(Math.PI / 2); ring.translate(0, 0.06, 0);
  gold.push(paint(ring, '#f0c25a'));
  // swallow-tailed banner hanging from the crossbar
  const cloth = new PlaneGeometry(0.76, 1.3, 6, 12);
  warp(cloth, (p) => {
    const v = 0.65 - p.y; // 0 at the bar
    if (v > 1.05) { const notch = 1 - Math.abs(p.x) / 0.38; p.y += Math.max(0, notch) * 0.25 * ((v - 1.05) / 0.25); }
  }, false);
  cloth.translate(0, 2.27 - 0.65, 0.02);
  paint(cloth, (p) => (Math.abs(p.x) > 0.33 ? C('#f0c25a') : mix(C('#1fa3a0'), C('#33c0b8'), (p.y - 1) / 1.3)));
  const pos = cloth.getAttribute('position');
  const sway = new Float32Array(pos.count);
  for (let i = 0; i < pos.count; i++) sway[i] = Math.min(1, Math.max(0, (2.27 - pos.getY(i)) / 1.3));
  cloth.setAttribute('aSway', new Float32BufferAttribute(sway, 1));
  cloth.computeVertexNormals();
  return [
    { name: 'pole', geometry: merge([paint(pole, '#2aa9a4'), paint(foot, '#2aa9a4'), paint(bar, '#2aa9a4')]), material: propMaterial('pod') },
    { name: 'gold', geometry: merge(gold), material: propMaterial('gold') },
    { name: 'banner', geometry: cloth, material: propMaterial('clothBanner') },
  ];
}

/** Snowy rock cluster, about 3 m across. */
export function rockCluster(): PropPart[] {
  const rocks: BufferGeometry[] = [], caps: BufferGeometry[] = [];
  const spec: [number, number, number, number][] = [[0, -0.2, 0.95, 1], [-0.95, 0.3, 0.55, 2], [0.95, 0.25, 0.6, 3], [-0.35, 0.8, 0.45, 4], [0.45, 0.85, 0.4, 5], [-1.4, 0.75, 0.3, 6], [1.45, 0.7, 0.32, 7]];
  for (const [x, z, s, seed] of spec) {
    const r = blob(s, s * 0.8, s * 0.9, { eH: 0.7, eV: 0.75, seg: 10, rings: 7 });
    warp(r, (p) => { p.multiplyScalar(1 + fbm(p.x * 2 + seed, p.y * 2, p.z * 2) * 0.22); if (p.y < -s * 0.3) p.y = -s * 0.3; });
    r.translate(x, s * 0.45, z);
    const rr = paint(r.index ? r.toNonIndexed() : r, (p) => mix(C('#5b5853'), C('#8a857d'), noise3(p.x * 3 + seed, p.y * 3, p.z * 3) * 0.5 + 0.5));
    rr.computeVertexNormals();
    rocks.push(rr);
    const cap = blob(s * 0.78, s * 0.42, s * 0.72, { seg: 16, rings: 8, latMin: -0.6 });
    warp(cap, (p) => { const l = fbm(p.x * 3 + seed, 0, p.z * 3); if (p.y < 0) p.y *= 0.9 + Math.max(0, l) * 2; else p.y *= 0.9 + l * 0.3; });
    cap.translate(x, s * 1.02, z);
    caps.push(snowPaint(cap));
  }
  return [
    { name: 'rock', geometry: merge(rocks), material: propMaterial('rock') },
    { name: 'snow', geometry: merge(caps), material: propMaterial('snow') },
  ];
}

/** Ice-block crowd terraces for the finish cavern: 12 m, three tiers, front +Z. Same seats as the grandstand. */
export function cavernTerrace(): PropPart[] {
  const ice: BufferGeometry[] = [], snow: BufferGeometry[] = [];
  const tiers = [{ z: 0, h: 0.6 }, { z: -1.5, h: 1.3 }, { z: -3.0, h: 2.0 }];
  tiers.forEach((t, i) => {
    for (let k = 0; k < 6; k++) {
      const b = rbox(1.0 - 0.02, t.h / 2, 0.8, 0.12, 2, 2, 2);
      displace(b, (p) => fbm(p.x * 2 + k, p.y * 2 + i, p.z * 2) * 0.03);
      b.translate(-5 + k * 2, t.h / 2, t.z);
      ice.push(icePaint(b, 2));
    }
    const cap = snowCap(6.05, 0.85, 0.1, i * 3, 0.8, 40); cap.translate(0, t.h + 0.03, t.z);
    snow.push(snowPaint(cap));
  });
  return [
    { name: 'ice', geometry: merge(ice), material: propMaterial('iceCells') },
    { name: 'snow', geometry: merge(snow), material: propMaterial('snow') },
  ];
}

