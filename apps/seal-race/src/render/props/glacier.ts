/**
 * Glacier Run props. All procedural.
 * Model space: +Y up, +Z = direction of travel, origin on the ground, metres.
 */
import {
  BufferGeometry, ConeGeometry, CylinderGeometry, ExtrudeGeometry, IcosahedronGeometry,
  PlaneGeometry, RingGeometry, Shape, SphereGeometry, TorusGeometry, Vector3,
} from 'three';
import { MAT } from '../look/materials';
import {
  C, bendArc, blob, displace, fbm, grid, icicle, kicker, lathe, merge, mix, noise3, paint, rand, rbox, smooth, snowCap, tube, warp,
} from './geo';
import { propMaterial } from './materials';
import type { PropPart } from './types';
import { buntingSpanGeometry } from './buntingGeometry';

const snowPaint = (g: BufferGeometry) => paint(g, (p, n) => mix(C('#e9f0fa'), C('#ffffff'), n.y * 0.5 + 0.5 + p.y * 0));

// ------------------------------------------------------------------ start area

/** Start pod: a shallow mint oval tub with a notched front and a glowing teal base strip. */
export function pod(): PropPart[] {
  const A = 0.47, B = 0.92; // half width (x), half length (z)
  const foot = (u: number) => {
    const t = u * Math.PI * 2;
    const e = 0.55; // superellipse: rounder than a box, fuller than an oval
    const c = Math.cos(t), s = Math.sin(t);
    // a touch narrower at the front, like a sled
    const front = s > 0 ? 1 - 0.1 * s : 1;
    return [Math.sign(c) * Math.pow(Math.abs(c), e) * A * front, Math.sign(s) * Math.pow(Math.abs(s), e) * B] as const;
  };
  // cross-section from the outer foot over the rim into the bowl (k = footprint scale, y)
  const prof: [number, number][] = [[1.02, 0.0], [1.06, 0.1], [1.05, 0.22], [0.99, 0.31], [0.9, 0.335], [0.8, 0.3], [0.74, 0.2], [0.66, 0.11], [0.5, 0.075], [0.2, 0.065], [0.0, 0.065]];
  const g = grid(64, prof.length - 1, (u, v, out) => {
    const i = Math.min(prof.length - 2, Math.floor(v * (prof.length - 1)));
    const f = v * (prof.length - 1) - i;
    const k = prof[i]![0] * (1 - f) + prof[i + 1]![0] * f;
    let y = prof[i]![1] * (1 - f) + prof[i + 1]![1] * f;
    const [x, z] = foot(u);
    const ang = u * Math.PI * 2; // +Z (front) at PI/2
    const df = Math.atan2(Math.sin(ang - Math.PI / 2), Math.cos(ang - Math.PI / 2));
    // rim: higher at the back, a soft U-notch at the front
    if (y > 0.09) {
      const rim = (y - 0.09);
      const notch = Math.exp(-((df / 0.32) ** 2)) * 0.92;
      const back = Math.exp(-(((Math.abs(df) - Math.PI) / 0.9) ** 2)) * 0.35;
      y = 0.09 + rim * (1 - notch + back);
    }
    out.set(x * k, y, z * k);
  }, true);
  paint(g, (p) => mix(C('#3f9f8f'), C('#7fcbbb'), Math.min(1, p.y / 0.33)));
  // glowing strip around the base
  const ring: Vector3[] = [];
  for (let i = 0; i <= 64; i++) { const [x, z] = foot(i / 64); ring.push(new Vector3(x * 1.05, 0.035, z * 1.05)); }
  const strip = paint(tube(ring, () => 0.03, 6), '#ffffff');
  return [
    { name: 'shell', geometry: merge([g]), material: propMaterial('pod') },
    { name: 'glow', geometry: strip, material: MAT.glowTeal },
  ];
}

/** Weathered grey crate with X braces and a drooping snow cap. */
export function crate(): PropPart[] {
  const wood: BufferGeometry[] = [];
  const H = 1.0, S = 0.4;
  const plank = (c: string, k: number) => (g: BufferGeometry) => paint(g, (p) => mix(C(c), C('#6f757e'), (noise3(p.x * 9 + k, p.y * 30, p.z * 9) * 0.5 + 0.5) * 0.35));
  // side panels: three planks per face
  for (let f = 0; f < 4; f++) {
    for (let k = 0; k < 4; k++) {
      // vertical boards, slightly uneven
      const b = rbox(S / 4 - 0.012, H / 2 - 0.01 - (k % 2) * 0.01, 0.03, 0.012, 1, 1, 1, 1);
      b.translate(-S + S / 4 + (k * S) / 2, H / 2, S - 0.03 - (k % 2) * 0.006);
      b.rotateY((f * Math.PI) / 2);
      wood.push(plank('#9aa0a8', f * 3 + k)(b));
    }
    // X brace
    for (const s of [-1, 1]) {
      const br = rbox(0.6, 0.045, 0.025, 0.012, 1, 1, 1, 1);
      br.rotateZ(s * Math.atan2(H - 0.16, 2 * S - 0.16));
      br.translate(0, H / 2, S + 0.012);
      br.rotateY((f * Math.PI) / 2);
      wood.push(plank('#80868f', f + 9)(br));
    }
    // top and bottom rails
    for (const y of [0.05, H - 0.05]) {
      const r = rbox(S, 0.05, 0.035, 0.015, 1, 1, 1, 1);
      r.translate(0, y, S + 0.005);
      r.rotateY((f * Math.PI) / 2);
      wood.push(plank('#868c95', f + 20)(r));
    }
  }
  // corner posts
  for (const x of [-1, 1]) for (const z of [-1, 1]) {
    const p = rbox(0.055, H / 2, 0.055, 0.02, 1, 1, 1, 1);
    p.translate(x * (S + 0.01), H / 2, z * (S + 0.01));
    wood.push(plank('#7a8089', x + z * 3)(p));
  }
  // open top: a recessed floor of boards, snow heaped on the rim
  const lid = rbox(S - 0.04, 0.02, S - 0.04, 0.01, 1, 1, 1, 1);
  lid.translate(0, H - 0.16, 0);
  wood.push(plank('#7d838c', 40)(lid));
  const rims: BufferGeometry[] = [];
  for (let f = 0; f < 4; f++) {
    const roll = blob(S + 0.06, 0.09, 0.1, { eH: 0.6, seg: 18, rings: 7 });
    warp(roll, (p) => {
      const lump = fbm(p.x * 4 + f * 3, 0, p.z * 4);
      p.y *= 1 + lump * 0.5;
      if (p.y < 0 && p.z > 0.02) p.y -= Math.max(0, lump + 0.2) * 0.12; // drips on the outside
    });
    roll.translate(0, H + 0.03, S - 0.04);
    roll.rotateY((f * Math.PI) / 2);
    rims.push(roll);
  }
  const inner = blob(S - 0.08, 0.05, S - 0.08, { eH: 0.4, seg: 16, rings: 5 });
  inner.translate(0, H - 0.12, 0);
  rims.push(inner);
  const cap = merge(rims);
  return [
    { name: 'wood', geometry: merge(wood), material: propMaterial('wood') },
    { name: 'snow', geometry: snowPaint(cap), material: propMaterial('snow') },
  ];
}

/** Carved ice bench with a wavy, cloud-like backrest. */
export function iceBench(): PropPart[] {
  const parts: BufferGeometry[] = [];
  const seat = rbox(0.98, 0.1, 0.32, 0.07, 6, 1, 2); seat.translate(0, 0.46, 0.02); parts.push(seat);
  const back = rbox(0.98, 0.36, 0.1, 0.08, 14, 6, 1);
  warp(back, (p) => {
    if (p.y > 0) {
      const u = p.x / 0.98;
      const bumps = 0.12 * Math.cos(u * Math.PI * 1.5) ** 2 + 0.06 * Math.cos(u * Math.PI * 3.5);
      p.y += (p.y / 0.36) * (bumps + 0.05);
    }
  });
  back.translate(0, 0.86, -0.25); parts.push(back);
  for (const s of [-1, 1]) {
    const leg = rbox(0.16, 0.22, 0.3, 0.06, 1, 2, 2); leg.translate(s * 0.74, 0.22, 0.0); parts.push(leg);
    const arm = rbox(0.12, 0.16, 0.34, 0.06, 1, 1, 2); arm.translate(s * 0.92, 0.6, -0.02); parts.push(arm);
  }
  const g = merge(parts.map((p) => displace(paint(p, '#ffffff'), (q) => fbm(q.x * 3, q.y * 3, q.z * 3) * 0.012)));
  return [{ name: 'ice', geometry: paint(g, (p) => mix(C('#d6f1fa'), C('#b4e0f0'), 1 - p.y)), material: propMaterial('iceFrost') }];
}

/** Thin grey metal pole with a ball top; bunting attaches at y = 2.05. */
export const BUNTING_TOP_Y = 2.05;
export function buntingPole(): PropPart[] {
  const pole = new CylinderGeometry(0.035, 0.045, 2.05, 8, 1); pole.translate(0, 1.02, 0);
  const ring = new TorusGeometry(0.05, 0.015, 6, 12); ring.rotateX(Math.PI / 2); ring.translate(0, 1.92, 0);
  const knob = new SphereGeometry(0.075, 10, 8); knob.translate(0, 2.1, 0);
  const foot = new CylinderGeometry(0.07, 0.09, 0.12, 10); foot.translate(0, 0.06, 0);
  const metal = merge([paint(pole, '#a2abb5'), paint(ring, '#c8cfd6'), paint(knob, '#e6eaee'), paint(foot, '#8d96a1')]);
  const mound = blob(0.24, 0.12, 0.24, { seg: 12, rings: 5, latMin: -0.3 });
  return [
    { name: 'metal', geometry: metal, material: propMaterial('metal') },
    { name: 'snow', geometry: snowPaint(mound), material: propMaterial('snow') },
  ];
}

/**
 * One bunting span between two attachment points (world or model space):
 * a sagging rope and triangular flags that sway in the wind (vertex shader,
 * per-span phase from the instance/model position). Returns rope + flags.
 * (Geometry in buntingGeometry.ts, pure, so the track's chunk worker can build it.)
 */
export function buildBuntingSpan(a: Vector3, b: Vector3, opts: { drop?: number; spacing?: number; seed?: number } = {}): PropPart[] {
  const g = buntingSpanGeometry(a, b, opts);
  return [
    { name: 'rope', geometry: g.rope, material: propMaterial('metal') },
    { name: 'flags', geometry: g.flags, material: propMaterial('cloth') },
  ];
}

/** A ready-made 6 m bunting span along X at pole-top height (x = -3 .. 3). */
export function bunting(): PropPart[] {
  return buildBuntingSpan(new Vector3(-3, BUNTING_TOP_Y, 0), new Vector3(3, BUNTING_TOP_Y, 0));
}

// ------------------------------------------------------------------ obstacles

/** Chunky bevelled translucent ice cube. */
export function iceBlock(): PropPart[] {
  const g = rbox(0.68, 0.5, 0.58, 0.24, 4, 3, 3);
  displace(g, (p) => fbm(p.x * 1.1 + 3, p.y * 1.1, p.z * 1.1) * 0.1 + noise3(p.x * 4, p.y * 4, p.z * 4) * 0.02);
  g.translate(0, 0.5, 0);
  paint(g, (p) => mix(C('#2f8fd0'), C('#8dd0f2'), p.y / 1.0));
  // inner crack sheets, seen through the ice
  const cracks: BufferGeometry[] = [];
  for (let k = 0; k < 3; k++) {
    const c = new PlaneGeometry(0.7 - k * 0.12, 0.5 - k * 0.08, 3, 2);
    warp(c, (p) => { p.z += noise3(p.x * 4 + k, p.y * 4, k) * 0.05; }, false);
    c.rotateY(rand(k, 2) * Math.PI); c.rotateX((rand(k, 3) - 0.5) * 1.2);
    c.translate((rand(k, 4) - 0.5) * 0.3, 0.5 + (rand(k, 5) - 0.5) * 0.2, (rand(k, 6) - 0.5) * 0.3);
    cracks.push(paint(c, '#ffffff'));
  }
  return [
    { name: 'ice', geometry: merge([g]), material: propMaterial('ice') },
    { name: 'cracks', geometry: merge(cracks), material: propMaterial('crackSheet') },
  ];
}

/** Lumpy packed snowball. */
export function snowball(): PropPart[] {
  const g = smooth(new IcosahedronGeometry(0.7, 9));
  displace(g, (p) => {
    // packed clumps: rounded bumps with creases between them
    const n = noise3(p.x * 2.6 + 1, p.y * 2.6, p.z * 2.6);
    const n2 = noise3(p.x * 5.2 + 7, p.y * 5.2, p.z * 5.2);
    return Math.sqrt(Math.max(0, n + 0.2)) * 0.16 + Math.max(0, n2) * 0.05 - 0.06 + fbm(p.x * 9, p.y * 9, p.z * 9) * 0.012;
  });
  g.translate(0, 0.66, 0);
  return [{ name: 'snow', geometry: paint(g, (p, n) => mix(C('#dfe8f6'), C('#ffffff'), 0.55 + n.y * 0.45)), material: propMaterial('snow') }];
}

/** Mirror ice: a thin glossy rounded plate, almost a decal. */
export function icePatch(): PropPart[] {
  const g = blob(0.82, 0.075, 1.3, { eH: 0.5, eV: 0.5, seg: 44, rings: 8, latMin: -0.5 });
  warp(g, (p) => { const k = 1 + noise3(p.x * 2, 0, p.z * 2) * 0.04; p.x *= k; p.z *= k; });
  g.translate(0, 0.03, 0);
  return [{ name: 'ice', geometry: paint(g, (p) => mix(C('#3f97df'), C('#8fcbf5'), Math.abs(p.x) / 0.85)), material: propMaterial('mirrorIce') }];
}

/** Fallen log spanning two lanes (3.6 m along X): bark, cut rings, snow on top, a branch stub. */
export function log(): PropPart[] {
  const L = 3.6, R = 0.36;
  const barkR = (ang: number, x: number) => R * (1 + 0.07 * Math.abs(Math.sin(ang * 9 + Math.sin(x * 1.7) * 1.2)) + fbm(x * 0.8, Math.cos(ang) * 2, Math.sin(ang) * 2) * 0.06);
  const bark = grid(36, 18, (u, v, out) => {
    const ang = u * Math.PI * 2, x = -L / 2 + v * L;
    const r = barkR(ang, x);
    out.set(x, R + Math.sin(ang) * r, Math.cos(ang) * r);
  }, true);
  paint(bark, (p) => mix(C('#4f4540'), C('#857a73'), noise3(p.x * 3, p.y * 16, p.z * 16) * 0.5 + 0.5));
  // cut ends: concentric rings
  const ends: BufferGeometry[] = [];
  for (const s of [-1, 1]) {
    const disc = new RingGeometry(0.001, R * 0.97, 36, 8);
    disc.rotateY(s * Math.PI / 2);
    disc.translate(s * (L / 2 + 0.005), R, 0);
    paint(disc, (p) => {
      const r = Math.hypot(p.y - R, p.z) / R;
      const ring = Math.sin(r * 26) * 0.5 + 0.5;
      return r > 0.9 ? C('#6b574a') : mix(C('#d9bd92'), C('#c09a6c'), ring * 0.8 + r * 0.2);
    });
    ends.push(disc);
  }
  // branch stub
  const stub = tube([new Vector3(0.7, R * 1.6, 0.05), new Vector3(0.8, R * 2.1, 0.1), new Vector3(0.86, R * 2.4, 0.12)], (t) => 0.08 * (1 - t * 0.5), 6);
  paint(stub, '#6d5a4d');
  // snow along the top, lumpy and drooping
  const snow = blob(L / 2 - 0.12, 0.13, R * 0.85, { eH: 0.5, eV: 0.6, seg: 40, rings: 8 });
  warp(snow, (p) => {
    const lump = fbm(p.x * 1.4, 0, p.z * 3);
    if (p.y < 0) p.y = p.y * 0.3 - Math.max(0, Math.abs(p.z) / (R * 0.85) - 0.4) * 0.25 * (0.7 + lump);
    else p.y *= 0.8 + lump * 0.7;
  });
  snow.translate(0, R * 1.86, 0);
  // lumps of snow sitting along the top
  const lumps: BufferGeometry[] = [snow];
  for (let k = 0; k < 4; k++) {
    const m = blob(0.32 + rand(k, 1) * 0.15, 0.14, R * 0.7, { seg: 14, rings: 7, latMin: -0.6 });
    m.translate(-1.3 + k * 0.85 + rand(k, 2) * 0.2, R * 1.95, (rand(k, 3) - 0.5) * 0.1);
    lumps.push(m);
  }
  return [
    { name: 'bark', geometry: merge([bark, ...ends, stub]), material: propMaterial('bark') },
    { name: 'snow', geometry: merge(lumps.map(snowPaint)), material: propMaterial('snow') },
  ];
}

/** Soft snow kicker: rises toward +Z, rounded lip, sides melt into the ground. */
export const RAMP_HALF_LEN = 1.5;
export const RAMP_H = 0.85;
/** The kicker's top over t in [0, 1] (z = -RAMP_HALF_LEN..+RAMP_HALF_LEN); Seals.tsx rides the seal's belly on it. */
export function rampTop(t: number): number {
  if (t < 0.84) return 0.03 + RAMP_H * Math.pow(Math.max(0, t) / 0.84, 1.9);
  const k = (t - 0.84) / 0.16;
  return RAMP_H * Math.max(0, Math.cos(Math.min(1, k) * Math.PI / 2)) ** 0.7 + 0.03;
}

export function ramp(): PropPart[] {
  // a packed-snow kicker: concave run-in that steepens into a rounded lip, short rounded back
  const W = 1.0, Lh = RAMP_HALF_LEN, H = RAMP_H;
  const top = rampTop;
  const g = kicker(W, Lh, top, 0.22, 36);
  warp(g, (p) => {
    // soft, hand-packed surface; sides slope out a little
    const l = fbm(p.x * 1.4, p.y * 1.4, p.z * 1.4);
    p.y += l * 0.035 * Math.min(1, p.y * 3);
    p.x *= 1 + (1 - Math.min(1, p.y / H)) * 0.12;
  });
  return [{ name: 'snow', geometry: paint(g, (_p, n) => mix(C('#e3ecf8'), C('#ffffff'), 0.35 + n.y * 0.65)), material: propMaterial('snow') }];
}

/** Ice cannon on a block base, barrel tilted up toward +Z. */
export function iceCannon(): PropPart[] {
  const base = rbox(0.42, 0.2, 0.42, 0.07, 2, 1, 2); base.translate(0, 0.2, -0.05);
  // hollow barrel: rounded breech, long body, thick muzzle lip, inner bore
  const barrel = lathe([[0, -0.75], [0.16, -0.72], [0.24, -0.62], [0.26, -0.4], [0.25, 0.42], [0.27, 0.52], [0.33, 0.56], [0.33, 0.68], [0.27, 0.72], [0.19, 0.7], [0.18, 0.4], [0.17, -0.3], [0.0, -0.32]], 24);
  barrel.rotateX(Math.PI / 2 - 0.8);
  barrel.translate(0, 0.62, 0.18);
  const th = Math.PI / 2 - 0.8;
  const collar = new CylinderGeometry(0.29, 0.29, 0.1, 20); collar.rotateX(th); collar.translate(0, 0.62 + 0.15 * Math.cos(th), 0.18 + 0.15 * Math.sin(th));
  return [
    { name: 'ice', geometry: merge([paint(base, '#8fcbe6')]), material: propMaterial('iceFrost') },
    { name: 'barrel', geometry: merge([paint(barrel, '#a9dcf0'), paint(collar, '#93cfe9')]), material: propMaterial('iceClear') },
  ];
}

// ------------------------------------------------------------------ dressing

function chevronShape(s: number, th: number): Shape {
  const sh = new Shape();
  sh.moveTo(-0.45 * s, 0.55 * s); sh.lineTo((-0.45 + th) * s, 0.55 * s); sh.lineTo((0.55) * s, 0);
  sh.lineTo((-0.45 + th) * s, -0.55 * s); sh.lineTo(-0.45 * s, -0.55 * s); sh.lineTo((0.55 - th) * s, 0); sh.closePath();
  return sh;
}

/** Glowing teal chevron sign: bevelled translucent body with a bright inner line; tip toward +Z, faces +-X. */
export function chevron(): PropPart[] {
  const body = new ExtrudeGeometry(chevronShape(1, 0.42), { depth: 0.1, bevelEnabled: true, bevelThickness: 0.05, bevelSize: 0.05, bevelSegments: 3, curveSegments: 4 });
  body.translate(0, 0, -0.05);
  const line = new ExtrudeGeometry(chevronShape(0.8, 0.12), { depth: 0.22, bevelEnabled: false });
  line.translate(0.03, 0, -0.11);
  for (const g of [body, line]) { g.rotateY(-Math.PI / 2); g.translate(0, 0.7, 0); }
  const stand = rbox(0.06, 0.12, 0.3, 0.04, 1, 1, 2); stand.translate(0, 0.08, 0);
  return [
    { name: 'body', geometry: merge([paint(body, '#33c9b8'), paint(stand, '#2bae9f')]), material: propMaterial('crystal') },
    { name: 'glow', geometry: paint(line, '#ffffff'), material: MAT.glowTeal },
  ];
}

function pineTiers(tiers: number, seg: number, rings: number): BufferGeometry {
  const parts: BufferGeometry[] = [];
  const trunk = new CylinderGeometry(0.12, 0.2, 1.0, 7); trunk.translate(0, 0.5, 0);
  parts.push(paint(trunk, '#6b5546'));
  const Htot = 5.2;
  for (let i = 0; i < tiers; i++) {
    const k = i / (tiers - 1);
    const rB = 1.05 * (1 - k * 0.7);
    const yB = 0.9 + k * (Htot - 1.9);
    const yT = yB + 0.75 - k * 0.1;
    const lobes = 7 + (i % 2);
    const tier = (under: boolean) => grid(seg, rings, (u, v, out) => {
      const th = u * Math.PI * 2 + i * 0.7;
      const lobe = Math.cos(th * lobes);
      const r = rB * v * (1 + 0.18 * lobe * v) * (under ? 1.03 : 0.95);
      // drooping skirt; the lobes sag at the tips
      const y = yT - (yT - yB) * Math.pow(v, 0.85) - Math.max(0, lobe) * 0.12 * v * v - (under ? 0.1 : 0);
      out.set(Math.cos(th) * r, y, Math.sin(th) * r);
    }, true);
    const top = paint(tier(false), (p) => {
      // the start: dark green needles carrying pillows of snow. Snow lies in
      // clumps on the inner, upper part of each tier; the drooping lobe tips
      // and the gaps between clumps show the green.
      const d = Math.hypot(p.x, p.z) / rB;
      const th = Math.atan2(p.z, p.x) - i * 0.7;
      const lobeTip = Math.max(0, Math.cos(th * lobes));
      const clump = noise3(p.x * 3.1 + i * 1.7, p.y * 2.0, p.z * 3.1) * 0.5 + noise3(p.x * 7, p.y * 7, p.z * 7) * 0.18;
      const reach = 0.5 + lobeTip * 0.22 + clump;
      const snow = Math.min(1, Math.max(0, (reach - d) * 7));
      const needles = mix(C('#1c4236'), C('#2c5a49'), noise3(p.x * 5, p.y * 5, p.z * 5) * 0.5 + 0.5);
      return mix(needles, mix(C('#dfe9f5'), C('#ffffff'), 1 - d), snow);
    });
    top.index?.array.reverse();
    top.computeVertexNormals();
    const under = tier(true);
    void 0;
    parts.push(top, paint(under, (p) => mix(C('#16302a'), C('#24463b'), Math.hypot(p.x, p.z) / rB)));
  }
  const tip = new ConeGeometry(0.16, 0.55, 6); tip.translate(0, Htot - 0.35, 0);
  parts.push(paint(tip, (p) => mix(C('#2f5a4b'), C('#f4f8fc'), (p.y - (Htot - 0.62)) / 0.4)));
  return merge(parts);
}

/** Stylised snowy pine: drooping lobed tiers, snow on top, dark green beneath. About 1.6k tris. */
export function pine(): PropPart[] {
  return [{ name: 'pine', geometry: pineTiers(8, 24, 3), material: propMaterial('pine') }];
}
/** Far-forest pine, same silhouette, about 300 tris. */
export function pineLod(): PropPart[] {
  return [{ name: 'pine', geometry: pineTiers(5, 9, 1), material: propMaterial('pine') }];
}

/** Faceted grey rock with a pillowy snow cap. */
function rockWithCap(rx: number, ry: number, rz: number, seed: number, detail = 1): { rock: BufferGeometry; snow: BufferGeometry } {
  const r = new IcosahedronGeometry(1, detail);
  warp(r, (p) => {
    const k = 1 + fbm(p.x * 1.3 + seed, p.y * 1.3, p.z * 1.3) * 0.28;
    p.multiplyScalar(k);
    if (p.y < -0.35) p.y = -0.35 - (p.y + 0.35) * 0.2; // flat-ish bottom
  });
  r.scale(rx, ry, rz);
  r.translate(0, ry * 0.35, 0);
  const rock = paint(r.index ? r.toNonIndexed() : r, (p) => mix(C('#5e646e'), C('#8d939c'), noise3(p.x * 2 + seed, p.y * 2, p.z * 2) * 0.5 + 0.5));
  rock.computeVertexNormals();
  const cap = blob(rx * 0.92, ry * 0.55, rz * 0.92, { seg: 22, rings: 9, latMin: -0.6 });
  warp(cap, (p) => {
    const lump = fbm(p.x * 2 + seed, 0, p.z * 2);
    if (p.y < 0) p.y = p.y * (0.9 + Math.max(0, lump) * 2.2); // drips down the sides
    else p.y *= 0.9 + lump * 0.3;
  });
  cap.translate(0, ry * 1.12, 0);
  return { rock, snow: snowPaint(cap) };
}

function rockModel(list: { rx: number; ry: number; rz: number; x: number; z: number; seed: number }[]): PropPart[] {
  const rocks: BufferGeometry[] = [], snows: BufferGeometry[] = [];
  for (const r of list) {
    const { rock, snow } = rockWithCap(r.rx, r.ry, r.rz, r.seed);
    rock.translate(r.x, 0, r.z); snow.translate(r.x, 0, r.z);
    rocks.push(rock); snows.push(snow);
  }
  return [
    { name: 'rock', geometry: merge(rocks), material: propMaterial('rock') },
    { name: 'snow', geometry: merge(snows), material: propMaterial('snow') },
  ];
}

/** Medium snow-capped rock. */
export const rock = () => rockModel([{ rx: 0.72, ry: 0.85, rz: 0.65, x: 0, z: 0, seed: 1 }, { rx: 0.28, ry: 0.24, rz: 0.26, x: 0.7, z: 0.35, seed: 4 }]);
/** Small snow-capped rock. */
export const rockSmall = () => rockModel([{ rx: 0.42, ry: 0.4, rz: 0.38, x: 0, z: 0, seed: 7 }, { rx: 0.18, ry: 0.14, rz: 0.17, x: 0.38, z: 0.22, seed: 2 }]);
/** Large boulder with pebbles, big snow cap. */
export const rockLarge = () => rockModel([
  { rx: 1.25, ry: 1.7, rz: 1.1, x: 0, z: 0, seed: 3 },
  { rx: 0.45, ry: 0.3, rz: 0.4, x: -1.35, z: 0.8, seed: 9 },
  { rx: 0.4, ry: 0.28, rz: 0.36, x: 1.4, z: 0.9, seed: 5 },
  { rx: 0.3, ry: 0.2, rz: 0.3, x: 0.3, z: 1.4, seed: 6 },
]);

/**
 * Frozen rock pillar for the hairpin. Built in UNIT space for the
 * placement scale (r, 24, r): radius 1, height 1; cap, skirt and icicles are
 * sized so they read right after that stretch.
 */
export function pillar(): PropPart[] {
  const body = grid(40, 14, (u, v, out) => {
    const th = u * Math.PI * 2;
    const ridge = Math.abs(Math.sin(th * 4.5 + fbm(Math.cos(th), Math.sin(th), v * 3) * 1.2));
    const r = (0.82 + 0.16 * ridge + fbm(Math.cos(th) * 2, v * 4, Math.sin(th) * 2) * 0.06) * (1 - v * 0.12);
    out.set(Math.cos(th) * r, v * 0.93, Math.sin(th) * r);
  }, true);
  paint(body, (p) => {
    const iceStreak = Math.max(0, noise3(Math.atan2(p.z, p.x) * 3, p.y * 6, 0));
    return mix(mix(C('#5f6875'), C('#8a95a3'), p.y), C('#8ec3e0'), iceStreak * 0.7 + (p.y < 0.25 ? (0.25 - p.y) * 2 : 0));
  });
  const skirt = blob(1.18, 0.05, 1.18, { seg: 32, rings: 6, latMin: -0.2 });
  displace(skirt, (p) => fbm(p.x * 2, p.y, p.z * 2) * 0.05);
  skirt.translate(0, 0.02, 0);
  const cap = blob(1.08, 0.075, 1.08, { seg: 36, rings: 10, eV: 0.7 });
  warp(cap, (p) => {
    const lump = fbm(p.x * 2.5, 0, p.z * 2.5);
    if (p.y < 0) p.y = p.y * 0.4 - Math.max(0, lump + 0.1) * 0.06;
    else p.y *= 1 + lump * 0.5;
  });
  cap.translate(0, 0.95, 0);
  const icicles: BufferGeometry[] = [];
  for (let k = 0; k < 14; k++) {
    const th = (k / 14) * Math.PI * 2 + rand(k, 1) * 0.3;
    const ic = icicle(0.04 + rand(k, 2) * 0.05, 0.07, k, 5);
    ic.translate(Math.cos(th) * 0.98, 0.93, Math.sin(th) * 0.98);
    icicles.push(paint(ic, '#d9f3fb'));
  }
  return [
    { name: 'rock', geometry: body, material: propMaterial('stone') },
    { name: 'snow', geometry: merge([snowPaint(cap), snowPaint(skirt)]), material: propMaterial('snow') },
    { name: 'ice', geometry: merge(icicles), material: propMaterial('iceClear') },
  ];
}

/**
 * Glowing glacier wall segment, 6 m long (x = -3 .. 3), 8 m tall, fluted like
 * the main downhill; tiles seamlessly along X. Front face toward +Z (the track).
 */
export function iceWall(): PropPart[] {
  const Lx = 6, H = 8;
  const face = grid(36, 18, (u, v, out) => {
    const x = (u - 0.5) * Lx, y = v * H;
    const a = u * Math.PI * 2;
    const flute = 0.32 * Math.sin(a * 3) + 0.14 * Math.sin(a * 7 + 1.3);
    const n = fbm(Math.cos(a) * 1.5, y * 0.25, Math.sin(a) * 1.5) * 0.35;
    const bulge = Math.sin(v * Math.PI) * 0.3;
    out.set(x, y, flute + n + bulge - v * 0.6);
  });
  face.index?.array.reverse();
  face.computeVertexNormals();
  paint(face, (p) => mix(mix(C('#5fb2da'), C('#9fd9ef'), p.y / H), C('#dff6fc'), Math.max(0, p.y / H - 0.82) * 4));
  const lip = rbox(Lx / 2, 0.35, 0.9, 0.3, 20, 1, 2);
  warp(lip, (p) => { p.y += fbm(p.x * 0.8, 0, p.z) * 0.15; if (p.y < 0 && p.z > 0.4) p.y -= Math.max(0, noise3(p.x * 2, 0, 1)) * 0.5; });
  lip.translate(0, H + 0.1, -0.75);
  return [
    { name: 'ice', geometry: face, material: propMaterial('iceDeep') },
    { name: 'snow', geometry: snowPaint(lip), material: propMaterial('snow') },
  ];
}

/** Frozen river ice plate, 10 x 10 m, with fish shadows drifting below. Tiles in world space. */
export function riverIce(): PropPart[] {
  const g = new PlaneGeometry(10, 10, 4, 4);
  g.rotateX(-Math.PI / 2);
  g.translate(0, 0.01, 0);
  return [{ name: 'ice', geometry: paint(g, '#7fd3e6'), material: propMaterial('riverIce') }];
}

/** Ice tube rib for the tunnel: inner radius 8.9, icicles at the crown, teal lights at the base. */
export const TUNNEL_RING_R = 8.9;
export function tunnelRing(): PropPart[] {
  const R = TUNNEL_RING_R, Ry = R * 0.82;
  const a0 = -0.08, a1 = Math.PI + 0.08;
  const len = Math.abs(a1 - a0) * (R + Ry) / 2;
  const rib = rbox(len / 2, 0.45, 0.55, 0.3, 40, 1, 2);
  warp(rib, (p) => { p.y += fbm(p.x * 0.6, p.y, p.z) * 0.18; p.z += noise3(p.x * 0.4, 0, 0) * 0.15; }, false);
  rib.translate(0, 0.4, 0);
  bendArc(rib, len, a0, a1, R, Ry);
  paint(rib, (p) => mix(C('#4fa6cf'), C('#bfeaf7'), Math.min(1, p.y / (Ry * 1.1))));
  const ics: BufferGeometry[] = [];
  for (let k = 0; k < 11; k++) {
    const a = 0.75 + (k / 10) * (Math.PI - 1.5);
    const L = 0.35 + rand(k, 1) * 0.9;
    const ic = icicle(L, 0.09 + rand(k, 2) * 0.05, k, 6);
    ic.translate(Math.cos(a) * (R - 0.05), Math.sin(a) * (Ry - 0.05), (rand(k, 3) - 0.5) * 0.6);
    ics.push(paint(ic, '#dff6fd'));
  }
  const lights: BufferGeometry[] = [];
  for (const s of [-1, 1]) for (const z of [-0.6, 0.6]) {
    const b = new SphereGeometry(0.16, 10, 8); b.scale(1, 1.4, 1); b.translate(s * (R - 0.35), 0.55, z);
    lights.push(paint(b, '#ffffff'));
  }
  return [
    { name: 'ice', geometry: rib, material: propMaterial('iceDeep') },
    { name: 'icicles', geometry: merge(ics), material: propMaterial('iceClear') },
    { name: 'glow', geometry: merge(lights), material: MAT.glowTeal },
  ];
}

/** Teal guide light on a short post. */
export function guideLight(): PropPart[] {
  const post = new CylinderGeometry(0.035, 0.05, 0.5, 8); post.translate(0, 0.25, 0);
  const cup = new CylinderGeometry(0.1, 0.07, 0.06, 10); cup.translate(0, 0.5, 0);
  const bulb = new SphereGeometry(0.1, 12, 8); bulb.scale(1, 1.45, 1); bulb.translate(0, 0.62, 0);
  return [
    { name: 'metal', geometry: merge([paint(post, '#56717f'), paint(cup, '#6d8c99')]), material: propMaterial('metal') },
    { name: 'glow', geometry: paint(bulb, '#ffffff'), material: MAT.glowTeal },
  ];
}

/** Soft cold light shaft cone hanging down from y = 0 (tunnel, canyon). */
export function lightShaft(): PropPart[] {
  const g = new ConeGeometry(1.6, 6.2, 18, 1, true);
  g.translate(0, -3.1, 0);
  // LOOK's shaft material wants v = 0 at the source (the apex, top)
  const uv = g.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
  return [{ name: 'shaft', geometry: g, material: MAT.shaftCold }];
}

// ------------------------------------------------------------------ finish

/**
 * Snow grandstand, 12 m long (x = -6 .. 6), three rounded tiers stepping up
 * and back (toward -Z); the front faces +Z. Use crowdSlots() for the seats.
 */
export const STAND_LEN = 12;
export const STAND_TIERS = [{ z: 0, h: 0.6 }, { z: -1.5, h: 1.3 }, { z: -3.0, h: 2.0 }];
export function grandstand(): PropPart[] {
  const parts: BufferGeometry[] = [];
  STAND_TIERS.forEach((t, i) => {
    const b = rbox(STAND_LEN / 2, t.h / 2, 0.85, 0.22, 24, 2, 2);
    warp(b, (p) => {
      const lump = fbm(p.x * 0.7 + i, p.y, p.z);
      p.y += (p.y > 0 ? 1 : 0) * lump * 0.06;
      p.z += lump * 0.05;
    });
    b.translate(0, t.h / 2, t.z);
    parts.push(b);
  });
  const g = merge(parts.map((p) => snowPaint(p)));
  return [{ name: 'snow', geometry: g, material: propMaterial('snow') }];
}

/** Sky-band ring of bevelled snow at the tunnel mouths: export helper for reuse. */
export function snowArc(R: number, Ry: number, a0: number, a1: number, thick: number): BufferGeometry {
  const len = Math.abs(a1 - a0) * (R + Ry) / 2;
  const g = rbox(len / 2, thick / 2, 0.6, thick * 0.45, 30, 1, 2);
  g.translate(0, thick / 2, 0);
  return snowPaint(bendArc(g, len, a0, a1, R, Ry));
}
