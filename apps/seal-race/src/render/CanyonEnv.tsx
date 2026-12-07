/**
 * Ice Canyon environment, built on the same four layers as Glacier
 * Run (spline, swept road, rule props, backdrop):
 *  - snow strip: the 5-lane road, rounded berms and the shoulder, swept along
 *    the spline (one mesh per 30 m chunk, streamed around the player);
 *  - canyon terrain per side, from the track data: tall banded ice walls
 *, a chasm with far cliffs, the frozen lake with its deep bed
 *, the waterfall pool, the finish cavern; blended
 *    over 12 m at section boundaries;
 *  - cave roofs with bright skylights (the icicle chamber, the finish cavern);
 *  - ice pillars in the zigzag switchbacks;
 *  - the branch routes the sim moves seals onto: the two underwater dive
 *    tunnels and the waterfall shortcut behind the frozen falls.
 * Rule-driven props, the start and finish areas and the items are shared
 * with Glacier Run (Track.tsx, Items.tsx).
 */
import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import {
  AdditiveBlending, BufferGeometry, CanvasTexture, CircleGeometry, Color, CylinderGeometry, DoubleSide, Float32BufferAttribute, Group, InstancedMesh, Matrix4, Mesh,
  MeshBasicMaterial, MeshStandardMaterial, Quaternion, Vector3,
} from 'three';
import type { Material } from 'three';
import { frameAt, halfWidthAt, makeFrame, spansOf, ROUTE_BASE, mainSOf } from './trackPath';
import type { BranchPath, Frame, TrackPath } from './trackPath';
import { extrude, hash01, ownedTexture } from './trackGeometry';
import type { ProfilePoint } from './trackGeometry';
import { BERM_OUT, frameMatrix, instanced, instancedParts } from './Track';
import { getModel } from './models/ModelLibrary';
import { iceLook } from './props/iceLook';
import { TUBE_CURB_X, TUBE_CURB_Y, TUBE_HALF, TUBE_SEG, tubeGroup } from './props/UnderwaterTube';
import { GlowCrystals, crystalRow } from './props/GlowCrystals';
import { Jellyfish } from './props/Jellyfish';
import type { JellySpot } from './props/Jellyfish';
import { WaterfallShimmer, waterfallShimmerMaterial } from './fx/waterfall';
import { MAT, variant } from './look/materials';
import { canyonSurfaces } from './canyonSurfaces';
import { CANYON_KIT, FLUTE_CANYON, fluteWall } from './walls';
import { compileAll, frameShared } from './shared';
import { fxBubbles } from './Effects';
import { PLAYER_SEAT, getRunner } from '../game/loop';
import { ChunkStreamer, VIEW_STEP_M, disposeTrackObjects, mergeStatic, standIns, tinyLike } from './chunks';
import { TERRAIN_CHUNK_M, TERRAIN_WINDOW } from './Track';
import { batchGeometry, buildTerrainBatch } from './terrain/batch';
import type { BatchJob, TerrainBatch } from './terrain/batch';
import { workerBatch } from './terrain/client';
import { ICE_BAND, ICE_BODY, ICE_FOOT, ICE_HI, ICE_SNOW, ICE_TOP, SNOW, SNOW_MID, BANK, BANK_TOP, K, sideAt, stripProfile, terrainProfile, wallColour, wallFace, fit } from './terrain/canyon';

const C = (h: string) => new Color(h);
// ------------------------------------------------------------------ pieces

interface RoofSpec { section: string; h: number; from?: number; to?: number; skylights?: number[]; reach?: number; /** a cavern roof TRACK draws (the ice cathedral), not PROPS' tunnel tube */ cavern?: boolean }

function buildRoofs(path: TrackPath, mat: Material): { meshes: Mesh[]; lights: Matrix4[] } {
  const specs = ((path.data.canyon?.roofs as RoofSpec[] | undefined) ?? []);
  const meshes: Mesh[] = [];
  const lights: Matrix4[] = [];
  for (const r of specs) {
    // the icicle chamber's roof is PROPS' tunnel tube now (props/Tunnels.tsx reads the same entry)
    if (r.section !== 'finish' && !r.cavern) continue;
    for (const sp of spansOf(path, r.section as never)) {
      const a = sp.from + (r.from ?? -4);
      const b = r.to !== undefined ? (r.to >= 0 ? sp.from + r.to : sp.to + r.to) : sp.to + 4;
      const reach = r.reach ?? 6;
      const prof = (s: number, f: Frame): ProfilePoint[] => {
        const w = halfWidthAt(s);
        const L = sideAt(path, s, -1, f), R = sideAt(path, s, 1, f);
        const xl = -(w + L.e + reach), xr = w + R.e + reach;
        const pts: ProfilePoint[] = [];
        const N = 18;
        for (let i = 0; i <= N; i++) {
          const t = i / N;
          const lat = xl + (xr - xl) * t;
          const arch = Math.sin(Math.PI * t);
          const lumpy = Math.sin(s * 0.23 + t * 9) * 0.9 + Math.sin(s * 0.61 + t * 23) * 0.4;
          const h = r.h * (0.62 + 0.38 * Math.pow(arch, 0.6)) + lumpy * arch;
          const c = ICE_BODY.clone().lerp(ICE_FOOT, arch * 0.7).lerp(ICE_BAND, Math.max(0, Math.sin(t * 31 + s * 0.1)) * 0.25);
          pts.push({ lat, h, c });
        }
        return pts;
      };
      const roof = new Mesh(extrude(path, a, b, prof, 1), mat);
      roof.name = `canyon-roof-${r.section}`;
      meshes.push(roof);
      for (const x of r.skylights ?? []) {
        const s = x >= 0 ? sp.from + x : sp.to + x;
        const lat = (hash01(s, 4) - 0.5) * 4;
        // a bright opening in the roof: faces down, blooms
        lights.push(frameMatrix(path, s, lat, r.h - 0.6));
      }
    }
  }
  return { meshes, lights };
}

/** Centre of the zigzag spiral: the mean of each section's bend centre, and its radius. */
export function spiralCentre(path: TrackPath): { c: Vector3; R: number; top: number; bottom: number } | null {
  const spans = spansOf(path, 'zigzag');
  if (!spans.length) return null;
  const c = new Vector3();
  let R = 0, n = 0, top = -Infinity, bottom = Infinity;
  for (const sp of spans) {
    const mid = (sp.from + sp.to) / 2;
    const f = frameAt(path, mid, makeFrame());
    let k = 0;
    for (let s = mid - 6; s <= mid + 6; s += 1) {
      const a = frameAt(path, s - 0.5, makeFrame()).t, b = frameAt(path, s + 0.5, makeFrame()).t;
      k -= a.z * b.x - a.x * b.z;
    }
    k /= 13;
    if (Math.abs(k) < 1e-3) continue;
    const r = 1 / Math.abs(k);
    c.add(f.p.clone().addScaledVector(f.r, Math.sign(k) * r));
    R += r; n++;
    top = Math.max(top, frameAt(path, sp.from, makeFrame()).p.y);
    bottom = Math.min(bottom, frameAt(path, sp.to, makeFrame()).p.y);
  }
  if (!n) return null;
  return { c: c.multiplyScalar(1 / n), R: R / n, top, bottom };
}

/**
 * The zigzag spiral's centre column from the canyon ice pillar (CanyonPillars draws it): copies stacked
 * from the pit floor to above the canyon rim, each turned against the last, overlapping so the snow skirt
 * of each copy reads as a ledge on the column. Empty when the GLB is missing (buildPillars draws the code one).
 */
export function spiralPillarStack(path: TrackPath): Matrix4[] {
  const sc = spiralCentre(path);
  if (!sc || getModel('canyon-ice-pillar').source !== 'glb') return [];
  const rad = Math.max(3, Math.min(6, sc.R - halfWidthAt(200) - BERM_OUT - 3.2));
  const k = rad * 2.3;
  const step = 1.367 * k * 0.8;
  const out: Matrix4[] = [];
  const q = new Quaternion(), up = new Vector3(0, 1, 0);
  let i = 0;
  for (let y = path.data.floorY - 2; y < sc.top + 30; y += step, i++) {
    q.setFromAxisAngle(up, i * 1.3);
    out.push(new Matrix4().compose(new Vector3(sc.c.x, y, sc.c.z), q, new Vector3(k * (1 - i * 0.015), k, k * (1 - i * 0.015))));
  }
  return out;
}

/** The giant banded ice pillar in the middle of the zigzag spiral, from the pit floor to above the canyon rim (code fallback). */
function buildPillars(path: TrackPath, mat: Material): Mesh[] {
  const sc = spiralCentre(path);
  if (!sc || getModel('canyon-ice-pillar').source === 'glb') return [];
  const rad = Math.max(3, Math.min(6, sc.R - halfWidthAt(200) - BERM_OUT - 3.2));
  const y0 = path.data.floorY, y1 = sc.top + 34;
  const H = y1 - y0;
  const g = new CylinderGeometry(rad * 0.95, rad * 1.25, H, 36, 40, true);
  const pos = g.getAttribute('position');
  const col = new Float32Array(pos.count * 3);
  const v = new Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    const th = Math.atan2(v.z, v.x);
    const y = v.y + H / 2;
    // fluted columns with slow swells, dark strata bands
    const bulge = 1 + Math.sin(th * 7 + y * 0.05) * 0.06 + Math.sin(th * 13 - y * 0.11) * 0.03 + Math.sin(y * 0.09) * 0.07;
    v.x *= bulge; v.z *= bulge;
    pos.setXYZ(i, v.x, v.y, v.z);
    const cc = wallColour(Math.max(0, y - (sc.bottom - y0) + 6), 44, th);
    col[i * 3] = cc.r; col[i * 3 + 1] = cc.g; col[i * 3 + 2] = cc.b;
  }
  g.setAttribute('color', new Float32BufferAttribute(col, 3));
  g.computeVertexNormals();
  const m = new Mesh(g, mat);
  m.name = 'canyon-pillar';
  m.position.set(sc.c.x, y0 + H / 2, sc.c.z);
  return [m];
}

/** Soft mist layers drifting in the pit round the pillar: additive, fogged, no depth write. */
function buildPitMist(path: TrackPath): Mesh[] {
  const sc = spiralCentre(path);
  if (!sc) return [];
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const gr = g.createRadialGradient(64, 64, 8, 64, 64, 64);
  // teal-tinted layers, so the depth of the pit reads from the road (the zigzag's misty abyss)
  gr.addColorStop(0, 'rgba(200,250,250,0.6)');
  gr.addColorStop(0.6, 'rgba(120,225,235,0.26)');
  gr.addColorStop(1, 'rgba(90,210,225,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 128, 128);
  const mat = new MeshBasicMaterial({ map: ownedTexture(new CanvasTexture(c)), transparent: true, depthWrite: false, side: DoubleSide, opacity: 0.8 });
  mat.name = 'canyon-pit-mist';
  // flat discs: both faces in one draw (two-pass transparent double-side drew each twice and re-derived its program)
  mat.forceSinglePass = true;
  const out: Mesh[] = [];
  for (const [dy, r] of [[-6, 1.0], [-14, 1.3], [-24, 1.6], [-36, 2.0]] as const) {
    const m = new Mesh(new CircleGeometry(sc.R * r, 40).rotateX(-Math.PI / 2), mat);
    m.position.set(sc.c.x, sc.bottom + dy, sc.c.z);
    m.renderOrder = 2;
    out.push(m);
  }
  // a cyan glow far down at the bottom of the pit: the abyss reads as deep, lit from below (additive)
  const glow = new MeshBasicMaterial({ map: mat.map, transparent: true, depthWrite: false, blending: AdditiveBlending, color: new Color('#3fe6e0').multiplyScalar(1.6), toneMapped: false });
  glow.name = 'canyon-pit-glow';
  glow.forceSinglePass = true;
  const deep = new Mesh(new CircleGeometry(sc.R * 1.3, 40).rotateX(-Math.PI / 2), glow);
  deep.position.set(sc.c.x, sc.bottom - 44, sc.c.z);
  deep.renderOrder = 1;
  out.push(deep);
  return out;
}

/**
 * Parts for the frozen falls: the GLB gets the ice-prop look (no transmission: it is huge) with
 * LOOK's shimmer on top; the code cascade keeps the shimmer on its 'falls' part only.
 */
function fallsParts() {
  const model = getModel('frozen-waterfall');
  if (model.source === 'glb') {
    return model.parts.map((p) => {
      const m = waterfallShimmerMaterial(iceLook(p.material, { key: 'frozen-falls', transmission: 0, cracks: 0.12, rim: 0.7 }), { strength: 0.8, scale: 24 }) as MeshStandardMaterial;
      // frosty white-blue rather than the texture's deep blue under the canyon light: lift and cool it
      m.color.setRGB(1.25, 1.3, 1.32);
      m.emissive.set('#5f9fbd');
      m.emissiveIntensity = 0.32;
      return { ...p, material: m };
    });
  }
  return model.parts.map((p) => (p.name === 'falls' ? { ...p, material: waterfallShimmerMaterial(p.material) } : p));
}

/** Frozen-waterfall GLB size: 1 x 0.857 x 0.694 model units (front +Z); x/y scale, and a flattened z. */
const FALLS_SCALE = new Vector3(24, 24, 7);
const FALLS_DEPTH = 0.694 * FALLS_SCALE.z;
/** The falls model on a track frame: origin at `lat` (its centre), foot at `h`, front facing -r (toward the pool). */
function fallsMatrix(f: Frame, lat: number, h: number, scale: Vector3, faceSign = -1): Matrix4 {
  const z = new Vector3(f.r.x, 0, f.r.z).normalize().multiplyScalar(faceSign);
  const y = new Vector3(0, 1, 0);
  const x = new Vector3().crossVectors(y, z);
  const p = f.p.clone().addScaledVector(f.r, lat).addScaledVector(f.u, h);
  return new Matrix4().makeBasis(x, y, z).scale(scale).setPosition(p);
}

/** The frozen waterfall on the spiral's far wall: the falls model (or PROPS' cascade), plus LOOK's shimmer. */
/**
 * the waterfall: a second, wide frozen falls ACROSS the pool, seen through the waterfall bend as in the waterfall: at the bend's
 * centre of curvature (the far side of the pool from the main road), facing the bend's middle. The road
 * sweeps round it at about the bend radius, so it never stands in the corridor.
 */
function poolFalls(path: TrackPath): Matrix4[] {
  if (getModel('frozen-waterfall').source !== 'glb') return [];
  const sp = spansOf(path, 'waterfall')[0];
  if (!sp) return [];
  const mid = (sp.from + sp.to) / 2;
  const f = frameAt(path, mid, makeFrame());
  // signed curvature from the tangents 6 m either side (+ = turning toward +r)
  const a = frameAt(path, mid - 6, makeFrame()).t, b = frameAt(path, mid + 6, makeFrame()).t;
  const turn = new Vector3().crossVectors(a, b).dot(f.u);
  const k = -turn / 12;
  if (Math.abs(k) < 1e-3) return [];
  const R = Math.min(70, 1 / Math.abs(k));
  const side = Math.sign(k);
  // the first spot along the bend's normal that stands clear of every part of the course (main and branches
  // run near here), else no second falls
  const clearOf = (x: number, z: number, d: number) => {
    const g = makeFrame();
    for (let ss = path.s0; ss < path.s0 + path.length; ss += 3) { frameAt(path, ss, g); if ((g.p.x - x) ** 2 + (g.p.z - z) ** 2 < d * d) return false; }
    for (const br of path.branches) for (let l = 0; l < br.length; l += 3) { frameAt(path, br.id * ROUTE_BASE + l, g); if ((g.p.x - x) ** 2 + (g.p.z - z) ** 2 < d * d) return false; }
    return true;
  };
  let c: Vector3 | null = null;
  for (const t of [0.95, 0.85, 0.75, 1.1, 1.25]) {
    const q = f.p.clone().addScaledVector(f.r, side * R * t);
    if (clearOf(q.x, q.z, 22)) { c = q; break; }
  }
  if (!c) return [];
  const face = new Vector3(f.p.x - c.x, 0, f.p.z - c.z).normalize();
  const y = new Vector3(0, 1, 0), x = new Vector3().crossVectors(y, face);
  const sc = new Vector3(24, 24, 8);
  return [new Matrix4().makeBasis(x, y, face).scale(sc).setPosition(c.x, f.p.y - 3, c.z)];
}

function spiralFalls(path: TrackPath): { mats: Matrix4[]; shimmer: { pos: [number, number, number]; yaw: number } } | null {
  // the deepest lobe: on the first lobes the cascade stood across the canyon approach to the spiral
  const zs = spansOf(path, 'zigzag');
  const sp = zs[zs.length - 1];
  if (!sp) return null;
  const s = (sp.from + sp.to) / 2;
  const f = frameAt(path, s, makeFrame());
  const w = halfWidthAt(s);
  // outside (left) wall foot: road edge + berm + shoulder
  const lat = -(w + BERM_OUT + 2.2 + 1.2);
  const glb = getModel('frozen-waterfall').source === 'glb';
  // the model's centre sits half its depth into the wall, its front at the wall foot, facing the road (+r)
  const sc = new Vector3(21, 21, 7);
  const m = glb ? fallsMatrix(f, lat - 0.694 * sc.z / 2 - 1.5, -1.2, sc, 1) : frameMatrix(path, s, lat, -0.3, new Vector3(4.2, 4.6, 2.2), Math.PI / 2 * -1 + Math.PI);
  const p = f.p.clone().addScaledVector(f.r, lat + 1.2).addScaledVector(f.u, -0.3);
  // the sheet faces the road (+r from the left wall)
  return { mats: [m], shimmer: { pos: [p.x, p.y, p.z], yaw: Math.atan2(f.r.x, f.r.z) } };
}

/**
 * Skylights (roof openings): a soft radial glow, bright in the middle and
 * fading to nothing at the rim, so it reads as daylight through the ice, not
 * a flat white disc. Additive, unlit, no depth write; LOOK's shafts fall from it.
 */
function skylightMat(): MeshBasicMaterial {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const gr = g.createRadialGradient(64, 64, 2, 64, 64, 64);
  gr.addColorStop(0, 'rgba(255,255,255,1)');
  gr.addColorStop(0.25, 'rgba(225,250,255,0.75)');
  gr.addColorStop(0.6, 'rgba(160,230,245,0.22)');
  gr.addColorStop(1, 'rgba(120,210,235,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 128, 128);
  return new MeshBasicMaterial({
    map: ownedTexture(new CanvasTexture(c)), color: new Color(1.6, 1.8, 1.9), toneMapped: false, fog: false, side: DoubleSide,
    transparent: true, depthWrite: false, blending: AdditiveBlending,
  });
}

// ------------------------------------------------------------------ branches

/** The branch's sideways swing from the track data (dive tunnels). */
function shapeSwing(path: TrackPath, b: BranchPath): number {
  return path.data.branches?.[String(b.id)]?.swing ?? 0;
}

/** Route-virtual s on branch b at local s. */
const vs = (b: BranchPath, l: number) => b.id * ROUTE_BASE + l;

interface DiveBits { meshes: Mesh[]; ribs: Matrix4[]; lights: Matrix4[]; spires: Matrix4[]; crystals: Matrix4[]; holes: Matrix4[]; glass: Matrix4[]; arches: Matrix4[]; glow: Matrix4[]; jelly: JellySpot[] }

/** the underwater tube: a glassy tube under the lake, ribs, guide lights, ice spires on the lake bed. */
function buildDive(path: TrackPath, b: BranchPath, mats: { glass: Material; floor: Material; ice: Material }, out: DiveBits): void {
  const g = b.toS - b.fromS;
  const ratio = b.length / g;
  // local s where the tube is deep enough to close over the seal
  const l0 = 6.5 * ratio, l1 = b.length - 10 * ratio;
  const rOf = (l: number) => {
    const k = Math.min(1, Math.max(0, Math.min((l - l0) / 5, (l1 - l) / 7)));
    return 1.7 + 1.5 * k * k * (3 - 2 * k);
  };
  const tube = (l: number): ProfilePoint[] => {
    const r = rOf(l);
    const hc = r * 0.42;
    const a0 = -Math.asin(hc / r);
    const pts: ProfilePoint[] = [];
    const N = 20;
    for (let i = 0; i <= N; i++) {
      const a = Math.PI - a0 - ((Math.PI - 2 * a0) * i) / N;
      pts.push({ lat: b.latC + Math.cos(a) * r, h: hc + Math.sin(a) * r, c: ICE_HI });
    }
    return pts;
  };
  const ownTube = getModel('underwater-tube-glass').source === 'glb' && getModel('underwater-tube-arch').source === 'glb';
  // the code-built glass tube only when the tube models are missing (UnderwaterTube.tsx draws them)
  if (!ownTube) out.meshes.push(new Mesh(extrude(path, vs(b, l0), vs(b, l1), (s) => tube(s - b.id * ROUTE_BASE), 0.5), mats.glass));
  out.meshes.push(new Mesh(extrude(path, vs(b, l0 - 0.5), vs(b, l1 + 0.5), (s) => {
    const r = rOf(s - b.id * ROUTE_BASE);
    const half = Math.sqrt(r * r - (r * 0.42) ** 2);
    return [{ lat: b.latC - half, h: 0.01, c: C('#bfeff2') }, { lat: b.latC, h: 0, c: C('#d8fbfb') }, { lat: b.latC + half, h: 0.01, c: C('#bfeff2') }];
  }, 0.5), mats.floor));
  if (ownTube) {
    // the tube: glass segments end to end along the dive spline (0.60 model units long), each
    // scaled so its glass half width (0.40) meets the code floor's edge; an arch at every 2nd segment;
    // glowing crystals on the curb strips; jellyfish outside the glass
    const half = (l: number) => { const r = rOf(l); return Math.sqrt(r * r - (r * 0.42) ** 2); };
    const f = makeFrame();
    let k = 0;
    for (let l = l0; l < l1; k++) {
      const sc = half(l) / TUBE_HALF;
      const len = TUBE_SEG * sc;
      const mid = Math.min(l + len / 2, l1);
      // a hair longer than its step so the joins never show a gap on the gentle curves
      out.glass.push(frameMatrix(path, vs(b, mid), b.latC, 0, new Vector3(sc, sc, sc * 1.03)));
      if (k % 2 === 0) out.arches.push(frameMatrix(path, vs(b, mid), b.latC, 0, new Vector3(sc, sc, sc)));
      l += len;
    }
    for (const sg of [-1, 1]) {
      out.glow.push(...crystalRow(l1 - l0 - 2, (d) => {
        const l = l0 + 1 + d;
        frameAt(path, vs(b, l), f);
        const x = half(l) / TUBE_HALF * TUBE_CURB_X;
        return { p: f.p.clone().addScaledVector(f.r, b.latC + sg * x).addScaledVector(f.u, half(l) / TUBE_HALF * TUBE_CURB_Y), up: f.u.clone(), along: f.t.clone() };
      }, b.id * 31 + (sg > 0 ? 7 : 3), 1.4));
    }
    // jellyfish where the in-tube camera sees them: in the open water just ahead of the camera, over the
    // tube's glass arc and a little to the sides (the lake bed's slopes hide anything low and wide), between
    // the glass top and the lake ice; 9 per tube
    const fm = makeFrame();
    for (let j = 0; j < 9; j++) {
      const l = l0 + 3 + ((l1 - l0 - 6) * (j + hash01(j, b.id + 40) * 0.8)) / 9;
      frameAt(path, vs(b, l), f);
      const sc = half(l) / TUBE_HALF;
      const top = 0.513 * sc;
      // the lake surface above this point (the main track runs alongside at road height)
      frameAt(path, b.fromS + ((b.toS - b.fromS) * l) / b.length, fm);
      const room = fm.p.y - 0.9 - (f.p.y + top + 0.5);
      if (room < 0.4) continue;
      const size = 0.3 + hash01(j, b.id + 44) * Math.min(0.8, room * 0.4);
      const up = top + 0.5 + size + hash01(j, b.id + 43) * Math.max(0, room - size * 2);
      const side = (hash01(j, b.id + 42) - 0.5) * 2 * (half(l) + 1.5);
      out.jelly.push({ pos: f.p.clone().addScaledVector(f.r, b.latC + side).addScaledVector(f.u, up), size });
    }
  } else {
    for (let l = l0 + 2; l < l1 - 1; l += 4.5) {
      const r = rOf(l);
      const k = r / 8.9;
      out.ribs.push(frameMatrix(path, vs(b, l), b.latC, -0.05, new Vector3(k * 1.08, k * 1.02, k * 0.7)));
    }
    for (let l = l0 + 1; l < l1; l += 2.2) {
      const r = rOf(l);
      const half = Math.sqrt(r * r - (r * 0.42) ** 2) - 0.25;
      for (const sg of [-1, 1]) out.lights.push(frameMatrix(path, vs(b, l), b.latC + sg * half, 0, new Vector3(0.8, 0.8, 0.8)));
    }
  }
  // ice spires and crystals on the lake bed, on the tube's outer side only (the other tube runs on the inner side)
  const outer = Math.sign(shapeSwing(path, b)) || (b.id % 2 ? -1 : 1);
  for (let l = l0; l < l1; l += 2.6) {
    const n = hash01(l * 3.1 + b.id, outer);
    const lat = b.latC + outer * (5.5 + n * 10);
    const sc = 0.8 + hash01(l, outer + 5) * 1.2;
    // base on the bed, tip at most ~2.5 m above the tunnel floor
    const hgt = Math.min(9, sc * (2.5 + n * 3));
    out.spires.push(frameMatrix(path, vs(b, l + n * 2), lat, -6.5, new Vector3(sc * 1.6, hgt, sc * 1.6), n * 6));
    if (hash01(l, 11) > 0.5) out.crystals.push(frameMatrix(path, vs(b, l + 1.3), b.latC + outer * (4.6 + n * 2), -3.2, new Vector3(1.4, 1.4, 1.4), n * 4));
  }
  // entry and exit holes on the snow road
  out.holes.push(frameMatrix(path, b.fromS, b.latC, 0.015));
  out.holes.push(frameMatrix(path, b.toS, b.latC, 0.015));
  void mats.ice;
}

interface ShortcutBits { meshes: Mesh[]; falls: Matrix4[]; icicles: Matrix4[]; crystals: Matrix4[]; pool: Mesh | null; shimmer: { pos: [number, number, number]; yaw: number; width: number; height: number } | null }

/** the waterfall: the narrow 2-lane passage behind the frozen falls, its cliff, the overhang and the pool in front. */
function buildShortcut(path: TrackPath, b: BranchPath, mats: { snow: Material; ice: Material; lake: Material }, out: ShortcutBits): void {
  const L = b.length;
  const half = 2.5; // two lanes (1.7 m) plus margin
  const ramp = (l: number) => Math.min(1, Math.max(0, Math.min(l - 3, L - 3 - l) / 9));
  // road: a raised causeway with low berms; the berms grow in after the split
  out.meshes.push(new Mesh(extrude(path, vs(b, 0), vs(b, L), (s, _f) => {
    const l = s - b.id * ROUTE_BASE;
    const k = ramp(l);
    const bh = 0.7 * k;
    const x = b.latC;
    return [
      { lat: x - half - 1.6, h: -2.6 * k - 0.02, c: ICE_HI },
      { lat: x - half - 1.1, h: bh * 0.6 + 0.02, c: BANK },
      { lat: x - half - 0.5, h: bh + 0.02, c: BANK_TOP },
      { lat: x - half, h: 0.03, c: SNOW },
      { lat: x, h: 0.03, c: SNOW_MID },
      { lat: x + half, h: 0.03, c: SNOW },
      { lat: x + half + 0.5, h: bh + 0.02, c: BANK_TOP },
      { lat: x + half + 1.1, h: bh * 0.6 + 0.02, c: BANK },
      { lat: x + half + 1.6, h: -2.6 * k - 0.02, c: ICE_HI },
    ];
  }, 0.5), mats.snow));
  // the cliff on the right of the passage, its teal-lit face, and the overhang roof
  const a = 7, z = L - 7;
  out.meshes.push(new Mesh(extrude(path, vs(b, a), vs(b, z), (s) => {
    const l = s - b.id * ROUTE_BASE;
    const k = Math.min(1, Math.min(l - a, z - l) / 5);
    const pts = wallFace(b.latC + half + 1.2, -2.6, 20 * k + 2, l * 0.1, 7).map((p) => {
      const col = (Math.sin(s * 0.5 + p.h * 0.2) * 0.6 + Math.sin(s * 1.3 + p.h * 0.5) * 0.25) * p.rough;
      return { lat: p.d + col, h: p.h, c: p.c };
    });
    return fit(pts.map((p) => ({ d: p.lat, h: p.h, c: p.c, rough: 0 })), 16).map((p) => ({ lat: p.d, h: p.h, c: p.c }));
  }, 0.75), mats.ice));
  out.meshes.push(new Mesh(extrude(path, vs(b, a + 2), vs(b, z - 2), (s) => {
    const l = s - b.id * ROUTE_BASE;
    const lump = Math.sin(l * 0.7) * 0.4;
    const x = b.latC;
    return [
      { lat: x + half + 3, h: 11, c: ICE_BODY },
      { lat: x + 1, h: 9.6 + lump, c: ICE_FOOT },
      { lat: x - half - 1.8, h: 9.2 + lump, c: ICE_HI },
      { lat: x - half - 3.2, h: 11.5, c: ICE_TOP },
      { lat: x - half - 3.0, h: 14, c: ICE_SNOW },
      { lat: x + half + 8, h: 17, c: ICE_SNOW },
    ];
  }, 1), mats.ice));
  // the waterfall: a tall, wide frozen falls along the pool side of the passage: three layered curtains of
  // fluted ice (the back one tallest), each with soft rounded column tops, frosty white-blue crests,
  // pale-blue recesses and a foot that flares out into the pool; mist rolls at the foot (shimmer)
  // The frozen-waterfall model when it is there (FALLS_SCALE: ~24 m wide, ~21 m tall, its plain
  // back against the passage, flattened in depth so it leaves the main road clear); the code-built
  // curtains are only the fallback
  const latBack = b.latC - half - 2.2;
  // (the track data's `fallsW` narrows the falls, so both its ends stay off the main road that wraps round the pool)
  const fallsW = path.data.branches?.[String(b.id)]?.fallsW ?? FALLS_SCALE.x;
  if (getModel('frozen-waterfall').source === 'glb') {
    const fm = frameAt(path, vs(b, L / 2), makeFrame());
    out.falls.push(fallsMatrix(fm, latBack - FALLS_DEPTH / 2, -3.2, new Vector3(fallsW, FALLS_SCALE.y, FALLS_SCALE.z)));
  } else out.meshes.push(buildFallsCurtains(path, b, a + 0.5, z - 0.5, latBack));
  // glowing, crack-veined ice pillars at both ends of the falls (the waterfall frames the falls with them)
  // (only the far end: a pillar at the near end stood in the main track's view of the falls)
  for (const [l, side] of [[z - 4, 1]] as const) {
    const fp = frameAt(path, vs(b, l), makeFrame());
    const at = fp.p.clone().addScaledVector(fp.r, b.latC - half - 9).addScaledVector(fp.u, -4);
    // never on the main road: skip it where its footprint (radius ~5.5 m with the flare) reaches the main bend
    const rad = 5.5;
    let clear = true;
    const mf = makeFrame();
    for (let ms = b.fromS - 20; ms <= b.toS + 20 && clear; ms += 1) {
      frameAt(path, ms, mf);
      const d = at.clone().sub(mf.p);
      if (Math.abs(d.dot(mf.t)) < rad && Math.abs(d.dot(mf.r)) < halfWidthAt(ms) + BERM_OUT + rad) clear = false;
    }
    if (!clear) continue;
    const pil = new Mesh(fallsPillarGeometry(4.2 + side * 0.3, 34, 7 + side).translate(at.x, at.y, at.z), mats.ice);
    pil.name = 'f8-pillar';
    out.meshes.push(pil);
  }
  for (let l = a + 2; l < z - 2; l += 2.6) {
    out.icicles.push(frameMatrix(path, vs(b, l), b.latC - half - 1.2 + hash01(l, 2) * 0.6, 9.4, new Vector3(1.1, 0.9 + hash01(l, 5) * 0.8, 1.1), hash01(l, 7) * 6));
    if (hash01(l, 13) > 0.45) out.crystals.push(frameMatrix(path, vs(b, l), b.latC + half + 1.0, 0, new Vector3(1.2, 1.2, 1.2), hash01(l, 8) * 6));
  }
  // LOOK's shimmer sheet over the middle of the curtain, facing the pool and the main bend (+Z of the sheet)
  {
    const fm = frameAt(path, vs(b, L / 2), makeFrame());
    const p = fm.p.clone().addScaledVector(fm.r, latBack - FALLS_DEPTH - 0.4).addScaledVector(fm.u, -2.4);
    // sheet +Z must face -r (toward the pool): yaw of the direction -r around Y
    const yaw = Math.atan2(-fm.r.x, -fm.r.z);
    out.shimmer = { pos: [p.x, p.y, p.z], yaw, width: Math.min(16, Math.max(12, z - a - 2)), height: 19 };
  }
  // the pool inside the horseshoe: a frozen disc between the passage and the main bend
  const spans = spansOf(path, 'waterfall');
  const sp = spans[0];
  if (sp) {
    const mid = (sp.from + sp.to) / 2;
    const fm = frameAt(path, mid, makeFrame());
    const fb = frameAt(path, vs(b, L / 2), makeFrame());
    const c = fm.p.clone().lerp(fb.p, 0.5);
    const rad = fm.p.distanceTo(fb.p) * 0.5 + 2;
    const disc = new Mesh(new CircleGeometry(rad, 48).rotateX(-Math.PI / 2), mats.lake);
    disc.position.set(c.x, Math.min(fm.p.y, fb.p.y) - 1.5, c.z);
    out.pool = disc;
  }
}

/**
 * the waterfall's frozen falls: layered fluted curtains in world space, one merged mesh. Each layer is a grid
 * along the branch (l) and up (v); columns bulge toward the pool (-r) with a rounded profile, tops
 * are soft scallops that curl back, and the foot flares out like ice piled at the base of a fall.
 * Front layers are lower and stand a little out from the back one, so the falls read as stepped
 * tiers of frozen flow, white at the crests and pale blue in the recesses.
 */
function buildFallsCurtains(path: TrackPath, b: BranchPath, l0: number, l1: number, latBack: number): Mesh {
  const layers = [
    { out: 0, top: 23, w: 2.6, deep: 1.2, seed: 1 },
    { out: 1.2, top: 17.5, w: 2.0, deep: 1.0, seed: 2 },
    { out: 2.2, top: 11.5, w: 1.6, deep: 0.85, seed: 3 },
  ];
  const foot = -3.2;
  const du = 0.22;
  const fr = makeFrame();
  const pos: number[] = [], col: number[] = [], idx: number[] = [];
  const crest = C('#f3faff'), mid = C('#d2ebf6'), recess = C('#86c2dc'), deepC = C('#5ea6c8'), base = C('#e2f3fa');
  const cc = new Color();
  for (const L of layers) {
    const nu = Math.max(2, Math.ceil((l1 - l0) / du));
    const nv = 34;
    const start = pos.length / 3;
    // per-column jitter, so the columns are not a regular comb
    const colW = (u: number) => L.w * (0.8 + hash01(Math.floor(u / L.w), 40 + L.seed) * 0.45);
    for (let iu = 0; iu <= nu; iu++) {
      const l = l0 + (l1 - l0) * (iu / nu);
      frameAt(path, vs(b, l), fr);
      const w = colW(l);
      const ph = ((l / w) % 1 + 1) % 1;
      const cIdx = Math.floor(l / w);
      // rounded column: 1 on the crest, 0 in the groove between columns
      const round = Math.sqrt(Math.max(0, 1 - (ph * 2 - 1) ** 2));
      const cTop = L.top + (hash01(cIdx, 50 + L.seed) - 0.5) * 3.2 + round * 1.1;
      // the ends of each curtain step down, so the falls read as a wide shape, not a slab
      const endK = Math.min(1, Math.min(l - l0, l1 - l) / 4);
      const top = foot + (cTop - foot) * (0.55 + 0.45 * endK);
      for (let iv = 0; iv <= nv; iv++) {
        const t = iv / nv;
        const v = foot + (top - foot) * t;
        // soft rounded top: within the last ~1.8 m the surface curls back over the lip
        const lip = Math.max(0, (v - (top - 1.8)) / 1.8);
        const curl = 1 - Math.sqrt(Math.max(0, 1 - lip * lip));
        // the foot flares out toward the pool (ice piled at the base)
        const flare = Math.max(0, 1 - (v - foot) / 3.2) ** 2 * 1.0;
        // slow ripples down each column (frozen flow)
        const ripple = Math.sin(v * 1.3 + cIdx * 2.1) * 0.1 + Math.sin(v * 0.37 + cIdx) * 0.18;
        const bulge = L.deep * round * (1 - curl * 0.9) + ripple * round;
        const lat = latBack - L.out - bulge - flare + curl * 0.8;
        const y = v - curl * 0.35;
        pos.push(
          fr.p.x + fr.r.x * lat + fr.u.x * y,
          fr.p.y + fr.r.y * lat + fr.u.y * y,
          fr.p.z + fr.r.z * lat + fr.u.z * y,
        );
        // colour: white crests and top, pale-blue grooves, a deeper blue low in the grooves
        const h = (v - foot) / Math.max(1, top - foot);
        cc.copy(recess).lerp(deepC, (1 - round) * (1 - h) * 0.6).lerp(mid, round * 0.8).lerp(crest, Math.max(round * round * 0.7, lip, Math.max(0, h - 0.82) * 4));
        if (flare > 0.4) cc.lerp(base, Math.min(1, flare - 0.4));
        col.push(cc.r, cc.g, cc.b);
      }
    }
    for (let iu = 0; iu < nu; iu++) {
      for (let iv = 0; iv < nv; iv++) {
        const a0 = start + iu * (nv + 1) + iv, a1 = a0 + nv + 1;
        idx.push(a0, a0 + 1, a1, a1, a0 + 1, a1 + 1);
      }
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  const m = new Mesh(g, waterfallShimmerMaterial(fallsIceMat(), { strength: 0.9, color: '#e8fbff' }));
  m.name = 'f8-cascade';
  return m;
}

let fallsMat: Material | null = null;
/** Frosty white-blue ice for the waterfall falls: vertex coloured, glossy, double-sided (seen from both routes). */
function fallsIceMat(): Material {
  // opaque (no transmission: a 30 m curtain through the transmission pass would cost a lot); the
  // frost reads from the vertex colours, a soft sheen and the shimmer patch
  fallsMat ??= new MeshStandardMaterial({ vertexColors: true, roughness: 0.32, metalness: 0, side: DoubleSide, emissive: '#2a5a70', emissiveIntensity: 0.25, envMapIntensity: 1.1 });
  return fallsMat;
}

/** A big fluted ice pillar for the sides of the waterfall falls (canyon ice: its cracks glow and pulse). */
function fallsPillarGeometry(rad: number, H: number, seed: number): BufferGeometry {
  const g = new CylinderGeometry(rad * 0.9, rad * 1.2, H, 32, 24, true);
  const p = g.getAttribute('position');
  const v = new Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const th = Math.atan2(v.z, v.x);
    const k = 1 + Math.sin(th * 6 + v.y * 0.06 + seed) * 0.07 + Math.sin(th * 11 - v.y * 0.13) * 0.035 + Math.sin(v.y * 0.11 + seed) * 0.06;
    p.setXYZ(i, v.x * k, v.y + H / 2, v.z * k);
  }
  g.computeVertexNormals();
  return g;
}

// ------------------------------------------------------------------ component

export function CanyonEnv({ path }: { path: TrackPath }) {
  const built = useMemo(() => {
    const surf = canyonSurfaces();
    const snowMat = surf.snow;
    const iceMat = surf.wall;
    // the stand-ins' profiles (the batches themselves are built in terrain/batch.ts)
    const strip = stripProfile(path);
    const left = terrainProfile(path, -1);
    const flute = CANYON_KIT ? { ...FLUTE_CANYON, depth: [0.4, 1.2] as [number, number] } : FLUTE_CANYON;
    // 90 m batches built in the chunk worker (terrain/worker.ts), one mesh per material:
    // the snow strip, and both sides' fluted walls merged (WALLS' columns, strata in the shader; with the
    // edge kit carrying the canyon wall segments the columns here are shallow: only the backing behind them)
    const job = (a: number, b: number): BatchJob => ({ style: 'canyon', a, b, flute });
    const make = (data: unknown, a: number): Mesh[] => {
      const t = data as TerrainBatch;
      const road = new Mesh(batchGeometry(t.road), snowMat);
      road.receiveShadow = true;
      road.name = 'canyon-road';
      const walls = new Mesh(batchGeometry(t.walls!), iceMat);
      walls.name = 'canyon-terrain';
      for (const m of [road, walls]) { m.userData.from = a; m.userData.ownGeometry = true; m.matrixAutoUpdate = false; }
      return [road, walls];
    };
    const terrain = new ChunkStreamer({
      name: 'canyon-terrain', from: path.s0, to: path.end, size: TERRAIN_CHUNK_M, viewStep: VIEW_STEP_M, ...TERRAIN_WINDOW,
      build: (a, b) => make(buildTerrainBatch(path, job(a, b)), a),
      request: (a, b) => workerBatch(path, job(a, b)),
      make: (data, a) => make(data, a),
    });
    terrain.prime(0);
    // one hidden stand-in per chunk program (road snow, fluted wall) for the shader warm-up
    const stand = standIns([
      { geometry: tinyLike(extrude(path, 0, 2, strip, 1)), material: snowMat },
      { geometry: tinyLike(fluteWall(extrude(path, 0, 2, left, 1), { ...flute, seed: 1 })), material: iceMat },
    ]);

    // frozen lake surface over the deep bed, both sides of the snow road
    const lakeMeshes: Mesh[] = [];
    for (const kind of ['lake', 'fish']) {
      for (const sp of spansOf(path, kind as never)) {
        for (const sgn of [-1, 1]) {
          lakeMeshes.push(new Mesh(extrude(path, sp.from - 5, sp.to + 5, (s, f) => {
            const w = halfWidthAt(s);
            const st = sideAt(path, s, sgn, f);
            const wall = st.pts[Math.min(K - 1, 9)]!;
            const pts = [{ lat: sgn * (w + st.e + 0.3), h: -0.55, c: SNOW }, { lat: sgn * (w + Math.max(st.e + 2, wall.d + 0.6)), h: -0.55, c: SNOW }];
            return sgn < 0 ? pts.reverse() : pts;
          }, 2), surf.lake));
        }
      }
    }

    // static pieces drawing the same way are merged (one draw per material)
    const lakes = mergeStatic(lakeMeshes, 'canyon-lakes');
    const roofs = buildRoofs(path, iceMat);
    const pillars = buildPillars(path, iceMat);
    // transparent mist discs: merged deepest first, so the one draw stays back to front (the camera is always above)
    const pitMist = mergeStatic(buildPitMist(path).reverse(), 'canyon-pit-mist');
    const zigFalls = spiralFalls(path);

    // branches
    const dive: DiveBits = { meshes: [], ribs: [], lights: [], spires: [], crystals: [], holes: [], glass: [], arches: [], glow: [], jelly: [] };
    const cut: ShortcutBits = { meshes: [], falls: [], icicles: [], crystals: [], pool: null, shimmer: null };
    for (const b of path.branches) {
      if (b.kind === 'dive') buildDive(path, b, { glass: surf.tubeGlass, floor: surf.tubeFloor, ice: iceMat }, dive);
      else buildShortcut(path, b, { snow: snowMat, ice: iceMat, lake: surf.lake }, cut);
    }
    const spireGeo = (() => {
      const g = new CylinderGeometry(0.05, 1, 1, 9, 6);
      g.translate(0, 0.5, 0);
      const p = g.getAttribute('position');
      const v = new Vector3();
      const col = new Float32Array(p.count * 3);
      for (let i = 0; i < p.count; i++) {
        v.fromBufferAttribute(p, i);
        const n = 1 + Math.sin(Math.atan2(v.z, v.x) * 3 + v.y * 5) * 0.18;
        v.x *= n; v.z *= n; v.x += Math.sin(v.y * 2.3) * 0.12;
        p.setXYZ(i, v.x, v.y, v.z);
        const c = C('#2f8fa6').lerp(C('#9be6ee'), v.y);
        col.set([c.r, c.g, c.b], i * 3);
      }
      g.setAttribute('color', new Float32BufferAttribute(col, 3));
      g.computeVertexNormals();
      return g;
    })();
    const branchGroup = new Group();
    dive.meshes.forEach((m) => { m.name = m.material === surf.tubeGlass ? 'dive-tube' : 'dive-floor'; });
    // the dive tube, culled per run of arches by distance (props/UnderwaterTube.tsx; updated in the frame hook below)
    const tube = dive.glass.length ? tubeGroup(dive.glass, dive.arches) : null;
    if (tube) branchGroup.add(tube);
    cut.meshes.forEach((m, i) => { if (!m.name) m.name = `shortcut-${['road', 'cliff', 'overhang'][i] ?? i}`; });
    // roofs, the code pillars, the dive floors and the shortcut's road and walls: merged per material
    const statics = mergeStatic([...roofs.meshes, ...pillars, ...dive.meshes, ...cut.meshes], 'canyon-static');
    if (cut.pool) branchGroup.add(cut.pool);
    branchGroup.add(instanced('tunnel-ring', dive.ribs), instanced('guide-light', dive.lights), instanced('crystal-cluster', [...dive.crystals, ...cut.crystals]),
      instanced('dive-hole', dive.holes), instancedParts(fallsParts(), [...cut.falls, ...(zigFalls?.mats ?? []), ...poolFalls(path)]),
      instanced('icicles', cut.icicles));
    const spireGroup = new Group();
    if (dive.spires.length) spireGroup.add(instancedGeo(spireGeo, surf.spire, dive.spires));

    const sky = skylightMat();
    const skyGroup = new Group();
    const discs = roofs.lights.map((m) => {
      const d = new Mesh(new CircleGeometry(4.2, 32).rotateX(Math.PI / 2), sky);
      d.renderOrder = 3;
      d.applyMatrix4(m);
      return d;
    });
    // the skylight discs lie apart in the roof: one draw for all of them
    for (const d of mergeStatic(discs, 'canyon-skylights')) skyGroup.add(d);

    // a deep canyon floor far below (fogged out like the chasm)
    const floorMat = variant(MAT.canyonIce, { color: '#2c6e94' });
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < path.n; i += 8) {
      minX = Math.min(minX, path.pos[i * 3]!); maxX = Math.max(maxX, path.pos[i * 3]!);
      minZ = Math.min(minZ, path.pos[i * 3 + 2]!); maxZ = Math.max(maxZ, path.pos[i * 3 + 2]!);
    }
    const floor = new Mesh(new CircleGeometry(2400, 32).rotateX(-Math.PI / 2), floorMat);
    floor.position.set((minX + maxX) / 2, path.data.floorY - 1, (minZ + maxZ) / 2);

    return { terrain, stand, lakes, statics, branchGroup, spireGroup, skyGroup, floor, shimmer: cut.shimmer, pitMist, zigFalls, tubeGlow: dive.glow, jelly: dive.jelly, tube };
  }, [path]);

  // free everything this environment built (each race remounts the scene)
  useEffect(() => () => {
    built.terrain.disposeAll();
    disposeTrackObjects(built.stand, built.branchGroup, built.spireGroup, built.skyGroup, built.floor, ...built.lakes, ...built.statics, ...built.pitMist);
  }, [built]);

  // warm-up: compile every program at mount (hidden stand-ins cover what later chunks use)
  const warm = useRef(false);
  // chunked track: build ahead within a frame budget, dispose behind (a seal on a branch counts at its main-track equivalent)
  useFrame((state) => {
    if (!warm.current) {
      warm.current = true;
      compileAll(state.gl, state.scene, state.camera);
      return;
    }
    const ps = mainSOf(path, Number.isNaN(frameShared.viewS) ? frameShared.s[PLAYER_SEAT] ?? 0 : frameShared.viewS);
    built.terrain.update(ps, getRunner()?.state.phase === 'countdown' ? 8 : 2.5);
    built.tube?.update(state.camera.position);
  });

  return (
    <group>
      <primitive object={built.terrain.group} />
      <primitive object={built.stand} />
      {built.lakes.map((m, i) => <primitive key={`l${i}`} object={m} />)}
      {built.statics.map((m, i) => <primitive key={`s${i}`} object={m} />)}
      {built.pitMist.map((m, i) => <primitive key={`m${i}`} object={m} />)}
      {built.zigFalls && <WaterfallShimmer position={built.zigFalls.shimmer.pos} rotationY={built.zigFalls.shimmer.yaw} width={16} height={17} bulge={1.2} />}
      <primitive object={built.branchGroup} />
      {built.tubeGlow.length > 0 && <GlowCrystals matrices={built.tubeGlow} />}
      {built.jelly.length > 0 && <Jellyfish spots={built.jelly} />}
      <primitive object={built.spireGroup} />
      <primitive object={built.skyGroup} />
      <primitive object={built.floor} />
      <Underwater path={path} />
      {built.shimmer && <WaterfallShimmer position={built.shimmer.pos} rotationY={built.shimmer.yaw} width={built.shimmer.width} height={built.shimmer.height} bulge={1.4} />}
    </group>
  );
}

function instancedGeo(geo: BufferGeometry, mat: Material, mats: Matrix4[]): InstancedMesh {
  const im = new InstancedMesh(geo, mat, Math.max(1, mats.length));
  mats.forEach((x, i) => im.setMatrixAt(i, x));
  im.count = mats.length;
  im.computeBoundingSphere();
  return im;
}

/**
 * Inside a dive tunnel: bubbles rising around the player (the look rig's
 * 'underwater' zone does the water fog and grade).
 */
function Underwater({ path }: { path: TrackPath }) {
  const tmp = useMemo(() => ({ v: new Vector3(), f: makeFrame(), acc: 0 }), []);
  useFrame((_, dt) => {
    if (frameShared.underwater < 0.3) return;
    tmp.acc += dt * 30;
    const s = frameShared.s[PLAYER_SEAT] ?? 0;
    while (tmp.acc > 1) {
      tmp.acc -= 1;
      frameAt(path, s + 2 + Math.random() * 14, tmp.f);
      tmp.v.copy(tmp.f.p).addScaledVector(tmp.f.r, frameShared.lat[PLAYER_SEAT]! + (Math.random() - 0.5) * 5).addScaledVector(tmp.f.u, Math.random() * 2.5);
      fxBubbles(tmp.v, 1);
    }
  });
  return null;
}
