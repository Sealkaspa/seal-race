#!/usr/bin/env node
/**
 * Crowd seal meshes: lower-detail copies of the final seal for the
 * cheering grandstands, in its own upright sitting pose.
 *
 * Source: assets-src/seal-final-source.glb (copy of Seal_3D_FINAL.glb,
 * only read). Steps: dequantise, bake the node transform, scale to 1 unit
 * tall (base on y = 0, nose toward +Z), sample the colour map at every vertex
 * (area-averaged; this needs python3 with Pillow to decode the WebP), weld by
 * position, then meshopt-simplify with the colours as attributes (so the eyes,
 * nose and belly keep their edges) to NEAR_TRIS and FAR_TRIS triangles, and a
 * sloppy DIST_TRIS copy for the seats beyond CROWD_DIST_DIST (a few pixels tall).
 * Per vertex it stores: position (int16), colour (rgb8), the flipper weight
 * `aArm` (-1..1, sign = side; from seal-skin.mjs, the same flipper region the
 * game seal's skin uses) and the body mask `aBody` (0..1, the teal skin; the
 * instance shade tints only that, never the face or belly).
 *
 * Writes src/render/props/crowdSealMesh.ts (data + the geometry builder + the
 * near/far material wrapper). Usage, from the repository root:
 *
 *   node apps/seal-race/scripts/build-crowd-seal.mjs
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { dequantize } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptSimplifier } from 'meshoptimizer';
import { BONE_REST, SRC_HEIGHT, flipperWeight } from './seal-skin.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, '../assets-src/seal-final-source.glb');
const OUT = resolve(HERE, '../src/render/props/crowdSealMesh.ts');
const NEAR_TRIS = 6000;
const FAR_TRIS = 1200;
const DIST_TRIS = 150;
const TEX = 512;

await Promise.all([MeshoptDecoder.ready, MeshoptSimplifier.ready]);
const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
const doc = await io.read(SRC);
await doc.transform(dequantize());
const root = doc.getRoot();
const node = root.listNodes().find((n) => n.getMesh());
const prim = node.getMesh().listPrimitives()[0];
const m = node.getWorldMatrix();
const pa = prim.getAttribute('POSITION');
const ua = prim.getAttribute('TEXCOORD_0');
const n = pa.getCount();

// colour map, area-averaged down to TEX x TEX, as raw RGB
const img = prim.getMaterial().getBaseColorTexture().getImage();
const py = spawnSync('python3', ['-c', `import sys, io
from PIL import Image
im = Image.open(io.BytesIO(sys.stdin.buffer.read())).convert('RGB').resize((${TEX}, ${TEX}), Image.BOX)
sys.stdout.buffer.write(im.tobytes())`], { input: Buffer.from(img), maxBuffer: 64 << 20 });
if (py.status !== 0) throw new Error(`decoding the colour map needs python3 + Pillow: ${py.stderr}`);
const rgb = py.stdout;

// positions: 1 unit tall, base on y = 0; colours per vertex
const pos = new Float32Array(n * 3);
const col = new Float32Array(n * 3);
const e = [0, 0, 0];
let top = 0;
for (let i = 0; i < n; i++) {
  pa.getElement(i, e);
  const [x, y, z] = e;
  pos[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
  pos[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
  pos[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
  top = Math.max(top, pos[i * 3 + 1]);
  ua.getElement(i, e);
  const u = Math.min(TEX - 1, Math.max(0, Math.floor(e[0] * TEX)));
  const v = Math.min(TEX - 1, Math.max(0, Math.floor(e[1] * TEX)));
  const o = (v * TEX + u) * 3;
  for (let k = 0; k < 3; k++) col[i * 3 + k] = rgb[o + k] / 255;
}
for (let i = 0; i < n * 3; i++) pos[i] /= top;
if (Math.abs(top - SRC_HEIGHT) > 0.01) console.warn(`source height ${top.toFixed(3)} differs from SRC_HEIGHT ${SRC_HEIGHT}`);

// weld by position (UV seams split vertices); a welded vertex keeps the first colour
const src = prim.getIndices().getArray();
const key = new Map();
const wid = new Uint32Array(n);
for (let i = 0; i < n; i++) {
  const k = `${Math.round(pos[i * 3] * 2e3)},${Math.round(pos[i * 3 + 1] * 2e3)},${Math.round(pos[i * 3 + 2] * 2e3)}`;
  let j = key.get(k);
  if (j === undefined) { j = i; key.set(k, i); }
  wid[i] = j;
}
// welded index list, without the triangles welding made degenerate
const tri = [];
for (let k = 0; k < src.length; k += 3) {
  const a = wid[src[k]], b = wid[src[k + 1]], c = wid[src[k + 2]];
  if (a !== b && b !== c && a !== c) tri.push(a, b, c);
}
const idx = Uint32Array.from(tri);

function lod(tris) {
  // near: colours weigh in so the painted edges survive; far: a sloppy collapse (seen beyond CROWD_LOD_DIST only)
  let [simp, err] = tris >= 3000
    ? MeshoptSimplifier.simplifyWithAttributes(idx, pos, 3, col, 3, [0.6, 0.6, 0.6], null, tris * 3, 0.5, [])
    : MeshoptSimplifier.simplifySloppy(idx, pos, 3, null, tris * 3, 0.2);
  // a denser source can stall above the budget; relax the colour weight, then the error bound
  for (const [w, e] of [[0.25, 1], [0.1, 2]]) {
    if (tris < 3000 || simp.length / 3 <= tris * 1.15) break;
    [simp, err] = MeshoptSimplifier.simplifyWithAttributes(idx, pos, 3, col, 3, [w, w, w], null, tris * 3, e, []);
  }
  if (simp.length / 3 > tris * 1.15) [simp, err] = MeshoptSimplifier.simplifySloppy(idx, pos, 3, null, tris * 3, 0.05);
  // the distant copy (a few pixels tall): any error, and a larger request when the sloppy collapse undershoots
  if (tris < 300) {
    for (const k of [1, 1.25, 1.5, 1.75, 2, 2.5, 3]) {
      [simp, err] = MeshoptSimplifier.simplifySloppy(idx, pos, 3, null, Math.round(tris * k) * 3, 1);
      if (simp.length / 3 >= tris * 0.9) break;
    }
  }
  const remap = new Map();
  const P = [], C = [], A = [], B = [];
  const I = new Uint16Array(simp.length);
  for (let k = 0; k < simp.length; k++) {
    const v = simp[k];
    let j = remap.get(v);
    if (j === undefined) {
      j = remap.size;
      remap.set(v, j);
      const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
      P.push(x, y, z);
      const r = col[v * 3], g = col[v * 3 + 1], b = col[v * 3 + 2];
      C.push(r, g, b);
      // flipper weight in source units (the flippers hang along the sides)
      A.push(Math.sign(x) * flipperWeight(x * SRC_HEIGHT, y * SRC_HEIGHT, z * SRC_HEIGHT));
      // body mask: teal skin = saturated, bright, green and blue above red (as the game skin's shader)
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = (mx - mn) / Math.max(mx, 1e-4);
      const ss = (a0, a1, t) => { const q = Math.min(1, Math.max(0, (t - a0) / (a1 - a0))); return q * q * (3 - 2 * q); };
      B.push(ss(0.12, 0.24, sat) * ss(0.32, 0.46, mx) * ss(0.03, 0.1, Math.min(g, b) - r));
    }
    I[k] = j;
  }
  const q = new Int16Array(P.length);
  for (let i = 0; i < P.length; i += 3) {
    q[i] = Math.round((P[i] / 0.6) * 32767);
    q[i + 1] = Math.round((P[i + 1] * 2 - 1) * 32767);
    q[i + 2] = Math.round((P[i + 2] / 0.6) * 32767);
  }
  const c8 = Uint8Array.from(C, (v) => Math.round(v * 255));
  const a8 = Int8Array.from(A, (v) => Math.round(v * 127));
  const b8 = Uint8Array.from(B, (v) => Math.round(v * 255));
  console.log(`crowd ${tris}: ${I.length / 3} tris, ${remap.size} verts, error ${err.toFixed(4)}`);
  return { q, c8, a8, b8, I, tris: I.length / 3, verts: remap.size };
}

const CODE = `import { BufferGeometry, Float32BufferAttribute, Int8BufferAttribute, Uint16BufferAttribute, Uint8BufferAttribute } from 'three';
import type { Camera, InstancedMesh, Material, Object3D, OrthographicCamera, Scene, WebGLProgramParametersWithUniforms, WebGLRenderer } from 'three';

interface Packed { pos: string; col: string; arm: string; body: string; idx: string }
/** Which copy: 0 / false near, 1 / true far, 2 distant. */
export type CrowdLod = boolean | 0 | 1 | 2;
const band = (l: CrowdLod): 0 | 1 | 2 => (l === true ? 1 : l === false ? 0 : l);

/** Beyond this camera distance (metres) a crowd seal draws the far copy instead of the near one. */
export const CROWD_LOD_DIST = 22;
/** Beyond this camera distance (metres) the far copy hands over to the distant one (~150 triangles, a few pixels tall). */
export const CROWD_DIST_DIST = 45;
/** At most this many seats (the nearest) draw the near copy; the far copy stops past CROWD_DRAW_DIST. */
export const CROWD_NEAR_MAX = 24;
export const CROWD_DRAW_DIST = 150;
/** Live limits (the quality profile's crowdNear / crowdDrawDist write these; defaults = the constants). */
export const crowdLimits = { nearMax: CROWD_NEAR_MAX, drawDist: CROWD_DRAW_DIST };

function bytes(s: string): ArrayBuffer {
  const bin = atob(s);
  const buf = new ArrayBuffer(bin.length);
  const u8 = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return buf;
}
const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

/**
 * One crowd seal, \`height\` metres tall: position, normal, color (the colour
 * map baked per vertex, linear), aArm (flipper weight, sign = side) and aBody
 * (teal-skin mask). \`lod\`: 0 (or false) the near copy, 1 (or true) the far copy, 2 the distant one.
 */
export function crowdSealGeometry(height: number, lod: CrowdLod = 0): BufferGeometry {
  const p = band(lod) === 2 ? DIST : band(lod) === 1 ? FAR : NEAR;
  const q = new Int16Array(bytes(p.pos));
  const pos = new Float32Array(q.length);
  for (let i = 0; i < q.length; i += 3) {
    pos[i] = (q[i]! / 32767) * 0.6 * height;
    pos[i + 1] = ((q[i + 1]! / 32767 + 1) / 2) * height;
    pos[i + 2] = (q[i + 2]! / 32767) * 0.6 * height;
  }
  const c8 = new Uint8Array(bytes(p.col));
  const col = new Float32Array(c8.length);
  for (let i = 0; i < c8.length; i++) col[i] = toLinear(c8[i]! / 255);
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new Float32BufferAttribute(col, 3));
  g.setAttribute('aArm', new Int8BufferAttribute(new Int8Array(bytes(p.arm)), 1, true));
  g.setAttribute('aBody', new Uint8BufferAttribute(new Uint8Array(bytes(p.body)), 1, true));
  g.setIndex(new Uint16BufferAttribute(new Uint16Array(bytes(p.idx)), 1));
  g.computeVertexNormals();
  return g;
}

/**
 * The crowd material for the near or the far copy, plus the instance
 * hand-over: every few frames each crowd InstancedMesh re-sorts its seats so
 * the near copy draws only the nearest CROWD_NEAR_MAX seats within CROWD_LOD_DIST of the camera, the
 * far copy the rest out to CROWD_DIST_DIST and the distant copy those beyond (by copying instance matrices and colours from
 * the seat list it captured on its first draw, and setting \`count\`). Each
 * seat is drawn once; a stand costs ~150 matrix copies every few frames. The
 * per-instance shade tints only the teal body, never the face or belly. All
 * other behaviour (cheering, hop, sway) comes from \`base\`.
 */
export function crowdLodMaterial(base: Material, lod: CrowdLod): Material {
  const want = band(lod);
  const m = base.clone();
  const prev = base.onBeforeCompile;
  const key = base.customProgramCacheKey();
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms, r: WebGLRenderer) => {
    prev.call(base, sh, r);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\\nattribute float aBody;')
      .replace('#include <color_vertex>', \`#include <color_vertex>
        #if defined( USE_COLOR ) && defined( USE_INSTANCING_COLOR )
          vColor.rgb = color.rgb * mix(vec3(1.0), instanceColor.rgb, aBody);
        #endif\`);
  };
  m.customProgramCacheKey = () => \`\${key}+crowd\`;
  m.onBeforeRender = (_r: WebGLRenderer, _s: Scene, camera: Camera, _g: BufferGeometry, object: Object3D) => {
    const mesh = object as InstancedMesh;
    if (!mesh.isInstancedMesh || (camera as OrthographicCamera).isOrthographicCamera) return;
    let found = seats.get(mesh);
    if (!found) {
      found = {
        mats: Float32Array.from(mesh.instanceMatrix.array.subarray(0, mesh.count * 16)),
        cols: mesh.instanceColor ? Float32Array.from(mesh.instanceColor.array.subarray(0, mesh.count * 3)) : null,
        n: mesh.count, tick: 0,
      };
      seats.set(mesh, found);
    }
    const st = found;
    if (st.tick++ % 6 !== 0) return;
    const im = mesh.instanceMatrix.array as Float32Array;
    const ic = mesh.instanceColor ? (mesh.instanceColor.array as Float32Array) : null;
    const e = mesh.matrixWorld.elements;
    const cx = camera.matrixWorld.elements[12]!, cy = camera.matrixWorld.elements[13]!, cz = camera.matrixWorld.elements[14]!;
    // squared camera distance of every seat; the near copy takes the nearest CROWD_NEAR_MAX within
    // CROWD_LOD_DIST, the far copy the rest out to CROWD_DRAW_DIST (both meshes see the same seats
    // and camera, so they split them the same way)
    const d = (st.d ??= new Float32Array(st.n));
    for (let i = 0; i < st.n; i++) {
      const lx = st.mats[i * 16 + 12]!, ly = st.mats[i * 16 + 13]!, lz = st.mats[i * 16 + 14]!;
      const x = e[0]! * lx + e[4]! * ly + e[8]! * lz + e[12]! - cx;
      const y = e[1]! * lx + e[5]! * ly + e[9]! * lz + e[13]! - cy;
      const z = e[2]! * lx + e[6]! * ly + e[10]! * lz + e[14]! - cz;
      d[i] = x * x + y * y + z * z;
    }
    const d2 = CROWD_LOD_DIST * CROWD_LOD_DIST;
    let cut = d2;
    let inNear = 0;
    for (let i = 0; i < st.n; i++) if (d[i]! <= d2) inNear++;
    const nearMax = crowdLimits.nearMax;
    if (nearMax <= 0) cut = -1;
    else if (inNear > nearMax) { const s = Array.from(d).filter((v) => v <= d2).sort((a, b) => a - b); cut = s[nearMax - 1]!; }
    const farMax = crowdLimits.drawDist * crowdLimits.drawDist;
    const distMin = CROWD_DIST_DIST * CROWD_DIST_DIST;
    let k = 0;
    for (let i = 0; i < st.n; i++) {
      const b = d[i]! <= cut ? 0 : d[i]! <= distMin ? 1 : 2;
      if (b !== want || d[i]! > farMax) continue;
      im.set(st.mats.subarray(i * 16, i * 16 + 16), k * 16);
      if (ic && st.cols) ic.set(st.cols.subarray(i * 3, i * 3 + 3), k * 3);
      k++;
    }
    mesh.count = k;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  };
  return m;
}
interface Seats { mats: Float32Array; cols: Float32Array | null; n: number; tick: number; d?: Float32Array }
const seats = new WeakMap<InstancedMesh, Seats>();
`;

const near = lod(NEAR_TRIS);
const far = lod(FAR_TRIS);
const dist = lod(DIST_TRIS);
const b64 = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');
const sh = BONE_REST['flipper.L'];
const pack = (l) => `{ pos: '${b64(l.q)}', col: '${b64(l.c8)}', arm: '${b64(l.a8)}', body: '${b64(l.b8)}', idx: '${b64(l.I)}' }`;
writeFileSync(OUT, `/**
 * Crowd seal meshes (written by scripts/build-crowd-seal.mjs from the
 * final seal; do not edit by hand: edit the script and rebuild). Upright sitting pose, nose toward +Z, 1 unit tall, base on y = 0,
 * body axis on x = 0. Near: ${near.tris} triangles, ${near.verts} vertices. Far: ${far.tris}
 * triangles, ${far.verts} vertices. Distant: ${dist.tris} triangles, ${dist.verts} vertices. Positions are int16: x / 0.6, y * 2 - 1, z / 0.6.
 */
${CODE}
/** Flipper pivot (shoulder) of the crowd seal, unit height: x on the +x side, y. */
export const CROWD_SEAL_SHOULDER: [number, number] = [${(sh[0] / SRC_HEIGHT).toFixed(4)}, ${(sh[1] / SRC_HEIGHT).toFixed(4)}];
const NEAR: Packed = ${pack(near)};
const FAR: Packed = ${pack(far)};
const DIST: Packed = ${pack(dist)};
`);
console.log(`wrote ${OUT}`);
