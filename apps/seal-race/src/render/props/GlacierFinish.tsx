/**
 * Glacier Run's finish (graphics pass): the flat checkered strip and the stone arch give way to
 *  - a glowing finish line across the snow: a band of teal hex cells with a bright core line that breathes
 *    (one draw, HDR so it blooms; the line sits exactly where the checkered strip was, at the sim's finish);
 *  - the ice arch (glacier-ice-arch.glb: snowy ice pillars, a hex emblem on the crown) spanning the
 *    road where glacierLayout.ts puts it (its front face on the line), the track's 3-D Kaspa logo (the official logo model, as on the stone arch) set in the
 *    emblem; the same arch, without the logo, over the long straights (GlacierDressing). Without the
 *    model (LOW stand-in) the arch is built from stacked hexagonal ice prisms with glowing seams;
 *  - spectators on the banks of the final straight: small groups of penguins and pale crowd seals that bob and
 *    cheer (instanced, the motion in the vertex shader).
 * The confetti burst when the leader crosses comes from the arch's crown too (Effects.tsx, archConfettiPoints).
 * All visual: the sim's finish is unchanged.
 */
import { useEffect, useMemo } from 'react';
import {
  AdditiveBlending, BufferGeometry, Color, CylinderGeometry, DoubleSide, Float32BufferAttribute, Group, InstancedMesh, Matrix4, Mesh,
  MeshStandardMaterial, Quaternion, ShaderMaterial, SphereGeometry, ConeGeometry, Vector3,
} from 'three';
import type { Material } from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { LOOK_TIME, MAT, variant } from '../look/materials';
import { profile } from '../look/quality';
import { extrude, hash01 } from '../trackGeometry';
import { frameAt, halfWidthAt, makeFrame } from '../trackPath';
import type { TrackPath } from '../trackPath';
import { getModel } from '../models/ModelLibrary';
import { archLogo3D, logoModelFor } from './arch';
import { LodProp } from './LodProp';
import { iceLook } from './iceLook';
import { glacierLayout } from './glacierLayout';
import { placementMatrix } from './GlacierLandmarks';
import { freezeStatic } from './freezeStatic';
import { BERM_OUT, SNOW } from '../terrain/glacier';

/** Arch: clear half width is set by the caller; these are its proportions (m). */
const ARCH_H = 7.4;
const PILLAR_R = 1.05;
const BEAM_R = 0.9;

/**
 * The arch model, in its own units (1 wide, 0.68 tall, 0.24 deep, pivot at the base centre): the clear
 * half width between the pillars at the base, the crown's top, and the hex emblem's centre and front face.
 */
export const ARCH_MODEL = 'glacier-ice-arch';
const GLB_INNER = 0.273;
const GLB_TOP = 0.681;
const GLB_EMBLEM_Y = 0.535;
/** The emblem's face (front, +Z) and the plain crown behind it (-Z). */
const GLB_EMBLEM_Z = 0.113;
const GLB_BACK_Z = 0.086;
const GLB_EMBLEM_D = 0.13;
export const hasArchModel = (): boolean => getModel(ARCH_MODEL).source === 'glb';
void GLB_INNER;

/** Only the triangles of `g` on one side of z = 0 (sign > 0: z > 0). */
function halfZ(g: BufferGeometry, sign: number): BufferGeometry {
  const n = g.index ? g.toNonIndexed() : g.clone();
  const pos = n.getAttribute('position');
  const keep: number[] = [];
  for (let t = 0; t < pos.count; t += 3) if (sign * (pos.getZ(t) + pos.getZ(t + 1) + pos.getZ(t + 2)) > 0) keep.push(t);
  const out = new BufferGeometry();
  for (const [name, attr] of Object.entries(n.attributes)) {
    const sz = attr.itemSize;
    const arr = new Float32Array(keep.length * 3 * sz);
    keep.forEach((t, i) => { for (let v = 0; v < 3; v++) for (let c = 0; c < sz; c++) arr[(i * 3 + v) * sz + c] = attr.getComponent(t + v, c); });
    out.setAttribute(name, new Float32BufferAttribute(arr, sz));
  }
  n.dispose();
  return out;
}
/** The arch model's material rule (shared by every arch, so one program). */
export const archLook = (m: Material): Material => iceLook(m, { key: ARCH_MODEL, transmission: 0, cracks: 0.12, rim: 0.5 });

function frameMat(path: TrackPath, s: number, lat: number, h: number): Matrix4 {
  const f = frameAt(path, s, makeFrame());
  const p = f.p.clone().addScaledVector(f.r, lat).addScaledVector(f.u, h);
  const q = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(f.r.clone().negate(), f.u, f.t));
  return new Matrix4().compose(p, q, new Vector3(1, 1, 1));
}

// ------------------------------------------------------------------ the glowing line
function lineMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    uniforms: { uTime: LOOK_TIME },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying float vDist;
      void main() {
        vUv = uv;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vDist = -mv.z;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      varying vec2 vUv;
      varying float vDist;
      // distance to the nearest hex cell edge (pointy-top hexes, unit cell)
      float hexEdge(vec2 p) {
        vec2 r = vec2(1.0, 1.7320508);
        vec2 h = r * 0.5;
        vec2 a = mod(p, r) - h;
        vec2 b = mod(p - h, r) - h;
        vec2 g = dot(a, a) < dot(b, b) ? a : b;
        vec2 q = abs(g);
        return 0.5 - max(dot(q, normalize(r)), q.x);
      }
      void main() {
        // x across the road (0..1, 9.6 m), y along it (0..1, 3.6 m)
        vec2 p = vec2(vUv.x * 9.6, vUv.y * 3.6) / 0.62;
        float e = hexEdge(p);
        float cell = 1.0 - smoothstep(0.0, 0.07, e);
        float mid = abs(vUv.y - 0.5);
        float core = 1.0 - smoothstep(0.03, 0.09, mid);
        float band = 1.0 - smoothstep(0.32, 0.5, mid);
        float pulse = 0.75 + 0.25 * sin(uTime * 2.4 - vUv.x * 6.0);
        vec3 teal = vec3(0.25, 1.0, 0.9);
        vec3 col = teal * (cell * 1.1 * band * pulse) + vec3(0.85, 1.0, 1.0) * core * 1.9 * pulse;
        float a = clamp(cell * band * 0.85 + core, 0.0, 1.0);
        if (a < 0.01) discard;
        gl_FragColor = vec4(col, a);
      }`,
    transparent: true,
    depthWrite: false,
    side: DoubleSide,
    blending: AdditiveBlending,
    toneMapped: false,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
  });
}

function lineGeometry(path: TrackPath, L: number): BufferGeometry {
  const g = extrude(path, L - 1.8, L + 1.8, (s) => {
    const w = halfWidthAt(s);
    return [{ lat: -w, h: 0.07, c: SNOW }, { lat: w, h: 0.07, c: SNOW }];
  }, 3.6);
  const uv = g.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) uv.setXY(i, i % 2, i < 2 ? 0 : 1);
  return g;
}

// ------------------------------------------------------------------ the ice hex arch
function hexPrism(r: number, h: number): BufferGeometry {
  const g = new CylinderGeometry(r, r, h, 6, 1, false);
  g.rotateY(Math.PI / 6);
  return g.toNonIndexed();
}

function archParts(clearHalf: number, trackId: string, withLogo = true): { ice: BufferGeometry; seams: BufferGeometry; logo: { geometry: BufferGeometry; material: Material }[] } {
  const ice: BufferGeometry[] = [];
  const seams: BufferGeometry[] = [];
  const px = clearHalf + PILLAR_R * 0.9;
  for (const side of [-1, 1]) {
    // a pillar: four stacked prisms, a little narrower going up and each turned a few degrees
    let y = 0;
    for (let k = 0; k < 4; k++) {
      const h = 1.85 - k * 0.12;
      const r = PILLAR_R * (1 - k * 0.07);
      const g = hexPrism(r, h - 0.08);
      g.rotateY((hash01(k * 3.1, side) - 0.5) * 0.5);
      g.translate(side * px, y + h / 2, 0);
      ice.push(g);
      const seam = hexPrism(r * 0.94, 0.09);
      seam.translate(side * px, y + h - 0.04, 0);
      seams.push(seam);
      y += h;
    }
  }
  // the crown: a row of prisms lying across the road, the middle one bigger
  const n = 7;
  const span = px * 2;
  for (let k = 0; k < n; k++) {
    const x = -span / 2 + (span * (k + 0.5)) / n;
    const big = k === (n - 1) / 2;
    const len = span / n - 0.1;
    const g = hexPrism(BEAM_R * (big ? 1.25 : 1), len);
    g.rotateZ(Math.PI / 2);
    g.translate(x, ARCH_H, 0);
    ice.push(g);
    if (k < n - 1) {
      const seam = hexPrism(BEAM_R * 0.92, 0.1);
      seam.rotateZ(Math.PI / 2);
      seam.translate(x + len / 2 + 0.05, ARCH_H, 0);
      seams.push(seam);
    }
  }
  const logoModel = getModel(logoModelFor(trackId));
  const logo = withLogo && logoModel.source === 'glb' ? archLogo3D(logoModel.parts, 2.3, ARCH_H - BEAM_R * 1.25 - 1.25, BEAM_R * 0.5, trackId) : [];
  return { ice: mergeGeometries(ice)!, seams: mergeGeometries(seams)!, logo: logo.map((p) => ({ geometry: p.geometry, material: p.material })) };
}

/** World points along the arch's crown (the confetti burst comes from them). */
export function archConfettiPoints(path: TrackPath): { p: Vector3; d: Vector3 }[] {
  const L = path.length;
  const f = frameAt(path, L, makeFrame());
  const half = halfWidthAt(L) + 1.3 + PILLAR_R * 0.9;
  const out: { p: Vector3; d: Vector3 }[] = [];
  // the model's crown (model units: across, height of its top there)
  const crown: [number, number][] = [[-0.36, 0.5], [-0.2, 0.62], [0, 0.68], [0.2, 0.62], [0.36, 0.5]];
  const a = hasArchModel() ? glacierLayout(path).finishArch[0] : undefined;
  for (let k = -2; k <= 2; k++) {
    const p = a
      ? new Vector3(...a.pos).addScaledVector(f.r, crown[k + 2]![0] * a.scale).addScaledVector(f.u, crown[k + 2]![1] * a.scale)
      : f.p.clone().addScaledVector(f.r, (k / 2) * half * 0.8).addScaledVector(f.u, ARCH_H + BEAM_R);
    const d = f.u.clone().multiplyScalar(0.8).addScaledVector(f.t, -0.4).addScaledVector(f.r, k * 0.15).normalize();
    out.push({ p, d });
  }
  return out;
}

// ------------------------------------------------------------------ spectators
const PENGUIN_DARK = new Color('#1b2534');
const PENGUIN_WHITE = new Color('#f3f5f7');
const PENGUIN_BEAK = new Color('#f3a23a');

function coloured(g: BufferGeometry, c: Color): BufferGeometry {
  const n = g.getAttribute('position').count;
  const col = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; }
  const out = g.index ? g.toNonIndexed() : g;
  if (out !== g) {
    const m = out.getAttribute('position').count;
    const c2 = new Float32Array(m * 3);
    for (let i = 0; i < m; i++) { c2[i * 3] = c.r; c2[i * 3 + 1] = c.g; c2[i * 3 + 2] = c.b; }
    out.setAttribute('color', new Float32BufferAttribute(c2, 3));
  } else out.setAttribute('color', new Float32BufferAttribute(col, 3));
  out.deleteAttribute('uv');
  return out;
}

/** A small cartoon penguin (about 0.75 m), facing +Z, feet at y = 0. Built from simple shapes, vertex coloured. */
function penguinGeometry(): BufferGeometry {
  const parts: BufferGeometry[] = [];
  const body = new SphereGeometry(0.24, 14, 10); body.scale(1, 1.38, 0.92); body.translate(0, 0.36, 0);
  parts.push(coloured(body, PENGUIN_DARK));
  const belly = new SphereGeometry(0.2, 12, 9); belly.scale(0.95, 1.3, 0.6); belly.translate(0, 0.33, 0.09);
  parts.push(coloured(belly, PENGUIN_WHITE));
  const head = new SphereGeometry(0.16, 12, 9); head.translate(0, 0.72, 0.01);
  parts.push(coloured(head, PENGUIN_DARK));
  const face = new SphereGeometry(0.12, 10, 8); face.scale(1.05, 0.9, 0.6); face.translate(0, 0.71, 0.08);
  parts.push(coloured(face, PENGUIN_WHITE));
  const beak = new ConeGeometry(0.04, 0.12, 8); beak.rotateX(Math.PI / 2); beak.translate(0, 0.69, 0.2);
  parts.push(coloured(beak, PENGUIN_BEAK));
  for (const s of [-1, 1]) {
    const eye = new SphereGeometry(0.022, 6, 5); eye.translate(s * 0.055, 0.75, 0.135);
    parts.push(coloured(eye, PENGUIN_DARK));
    const flip = new SphereGeometry(0.1, 8, 6); flip.scale(0.32, 1.5, 0.75); flip.rotateZ(s * 0.35); flip.translate(s * 0.25, 0.4, 0);
    parts.push(coloured(flip, PENGUIN_DARK));
    const foot = new SphereGeometry(0.07, 8, 5); foot.scale(0.85, 0.3, 1.3); foot.translate(s * 0.09, 0.02, 0.07);
    parts.push(coloured(foot, PENGUIN_BEAK));
  }
  return mergeGeometries(parts)!;
}

/** Penguins bob and lean in the vertex shader (phase from the instance), so the CPU never touches them. */
function penguinMaterial(): MeshStandardMaterial {
  const m = new MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0, envMapIntensity: 0.6 });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = LOOK_TIME;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;')
      .replace('#include <begin_vertex>', /* glsl */ `#include <begin_vertex>
        {
          float ph = float(gl_InstanceID) * 1.618;
          float hop = max(0.0, sin(uTime * (5.0 + mod(ph, 2.0)) + ph * 3.0));
          transformed.y += hop * hop * 0.12;
          float lean = sin(uTime * 2.2 + ph) * 0.08;
          transformed.x += transformed.y * lean;
        }`);
  };
  m.customProgramCacheKey = () => 'glacier-penguin';
  return m;
}

const CROWD_SHADES = ['#ece3d2', '#d8d2c6', '#c4c6c9', '#f2ece1', '#b5bbc0', '#a8d0c9'].map((h) => new Color(h));

/** Penguin and crowd-seal groups on both banks between `from` and `to` (m), skipping [skipA, skipB]. */
export function spectatorSpots(path: TrackPath, from: number, to: number, every = 10, skipA = Infinity, skipB = -Infinity): { penguins: Matrix4[]; seals: Matrix4[] } {
  const penguins: Matrix4[] = [];
  const seals: Matrix4[] = [];
  const f = makeFrame();
  const v = new Vector3(), q = new Quaternion(), up = new Vector3(0, 1, 0), sc = new Vector3();
  const density = Math.max(0.4, profile().propDensity);
  let k = 0;
  // groups every ~14 m on alternating banks along the final straight, clear of the grandstands (L+2)
  for (let s = from; s < to; s += every / density, k++) {
    if (s > skipA && s < skipB) continue;
    for (const side of [-1, 1] as const) {
      if (hash01(k, side * 7) < 0.3) continue;
      const count = 2 + Math.floor(hash01(k, side * 11) * 4);
      for (let i = 0; i < count; i++) {
        const ss = s + (i - count / 2) * 0.75 + (hash01(k * 9 + i, side) - 0.5) * 0.4;
        frameAt(path, ss, f);
        const lat = side * (halfWidthAt(ss) + BERM_OUT + 0.55 + hash01(k * 5 + i, side * 3) * 1.1);
        v.copy(f.p).addScaledVector(f.r, lat);
        // face the road (a little toward the oncoming racers)
        const toRoad = f.r.clone().multiplyScalar(-side).addScaledVector(f.t, -0.35).normalize();
        q.setFromUnitVectors(new Vector3(0, 0, 1), new Vector3(toRoad.x, 0, toRoad.z).normalize());
        q.multiply(new Quaternion().setFromAxisAngle(up, (hash01(i, k) - 0.5) * 0.5));
        const seal = hash01(k * 3 + i, side * 13) < 0.35;
        const scale = seal ? 0.85 + hash01(i, k + 2) * 0.15 : 1.15 + hash01(i, k + 4) * 0.35;
        (seal ? seals : penguins).push(new Matrix4().compose(v.clone(), q.clone(), sc.set(scale, scale, scale)));
      }
    }
  }
  return { penguins, seals };
}

/** The instanced penguins and crowd seals for a set of spots (two or three draws). */
export function spectatorMeshes(spots: { penguins: Matrix4[]; seals: Matrix4[] }): { group: Group; own: BufferGeometry[]; mats: Material[] } {
  const group = new Group();
  group.name = 'spectators';
  const pg = new InstancedMesh(penguinGeometry(), penguinMaterial(), Math.max(1, spots.penguins.length));
  spots.penguins.forEach((m, i) => pg.setMatrixAt(i, m));
  pg.count = spots.penguins.length;
  pg.computeBoundingSphere();
  pg.name = 'penguins';
  group.add(pg);
  const crowd = getModel('crowd-seal');
  for (const part of crowd.parts) {
    const im = new InstancedMesh(part.geometry, part.material, Math.max(1, spots.seals.length));
    spots.seals.forEach((m, i) => { im.setMatrixAt(i, m); im.setColorAt(i, CROWD_SHADES[Math.floor(hash01(i, 21) * CROWD_SHADES.length)]!); });
    im.count = spots.seals.length;
    im.computeBoundingSphere();
    group.add(im);
  }
  return { group, own: [pg.geometry], mats: [pg.material as Material] };
}

/** An ice hex arch over the road at s (no logo): pillars and crown of hexagonal ice prisms with glowing seams. */
export function iceArchGroup(path: TrackPath, s: number, clearHalf: number): { group: Group; own: BufferGeometry[] } {
  const parts = archParts(clearHalf, '', false);
  const group = new Group();
  group.matrixAutoUpdate = false;
  group.matrix.copy(frameMat(path, s, 0, -0.1));
  const ice = new Mesh(parts.ice, variant(MAT.canyonIce, { color: '#eafcff' }));
  ice.castShadow = true;
  ice.receiveShadow = true;
  group.add(ice, new Mesh(parts.seams, MAT.glowTealPlain));
  return { group, own: [parts.ice, parts.seams] };
}

// ------------------------------------------------------------------ component
export function GlacierFinish({ path, clearHalf, trackId }: { path: TrackPath; clearHalf: number; trackId: string }) {
  const L = path.length;
  const built = useMemo(() => {
    const root = new Group();
    root.name = 'glacier-finish';
    // the glowing line
    const lineGeo = lineGeometry(path, L);
    const line = new Mesh(lineGeo, lineMaterial());
    line.renderOrder = 2;
    line.name = 'finish-glow-line';
    root.add(line);
    const own: BufferGeometry[] = [lineGeo];
    // the arch: the model (drawn by the LodProp below) with the logo in its emblem, or the prism arch
    const archGroup = new Group();
    archGroup.matrixAutoUpdate = false;
    const logoModel = getModel(logoModelFor(trackId));
    const placed = hasArchModel() ? glacierLayout(path).finishArch[0] : undefined;
    if (placed) {
      // the layout's arch (its front face on the finish line, the emblem toward the oncoming seals)
      const k = placed.scale;
      archGroup.matrix.copy(placementMatrix(placed, 1));
      if (logoModel.source === 'glb') {
        // the logo in the emblem (facing the oncoming seals) and on the crown's plain back (facing the finish camera)
        const front = archLogo3D(logoModel.parts, GLB_EMBLEM_D * k, GLB_EMBLEM_Y * k, GLB_EMBLEM_Z * k, trackId);
        const back = archLogo3D(logoModel.parts, GLB_EMBLEM_D * k, GLB_EMBLEM_Y * k, GLB_BACK_Z * k, trackId);
        front.forEach((p, i) => {
          const g = mergeGeometries([halfZ(p.geometry, 1), halfZ(back[i]!.geometry, -1)])!;
          p.geometry.dispose();
          back[i]!.geometry.dispose();
          const m = new Mesh(g, p.material);
          m.renderOrder = 1;
          archGroup.add(m);
          own.push(g);
        });
      }
    } else {
      const arch = archParts(clearHalf, trackId);
      archGroup.matrix.copy(frameMat(path, L, 0, -0.1));
      const iceMesh = new Mesh(arch.ice, variant(MAT.canyonIce, { color: '#eafcff' }));
      iceMesh.castShadow = true;
      iceMesh.receiveShadow = true;
      archGroup.add(iceMesh, new Mesh(arch.seams, MAT.glowTealPlain));
      for (const p of arch.logo) { const m = new Mesh(p.geometry, p.material); m.renderOrder = 1; archGroup.add(m); }
      own.push(arch.ice, arch.seams);
    }
    root.add(archGroup);
    // spectators
    const crowd = spectatorMeshes(spectatorSpots(path, L - 170, L + 26, 10, L - 26, L + 4));
    root.add(crowd.group);
    own.push(...crowd.own);
    // the line, the arch and its logo, the crowd: placed once (the arch group keeps its hand-set matrix)
    freezeStatic(root);
    return { root, own, mats: [line.material, ...crowd.mats] };
  }, [path, L, clearHalf, trackId]);
  useEffect(() => () => { for (const g of built.own) g.dispose(); for (const m of built.mats) m.dispose(); }, [built]);
  const archMats = useMemo(() => (hasArchModel() ? glacierLayout(path).finishArch.map((p) => placementMatrix(p)) : []), [path]);
  return (
    <>
      <primitive object={built.root} />
      {archMats.length > 0 && <LodProp name={ARCH_MODEL} matrices={archMats} near={160} far={900} shadow={160} look={archLook} />}
    </>
  );
}
