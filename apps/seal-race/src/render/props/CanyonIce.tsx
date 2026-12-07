/**
 * Ice Canyon dressing from the models:
 *  - ice-crystal-spikes.glb (origin at the ground centre): crystal clusters
 *    at the foot of the canyon walls and on the finish cavern floor, never on
 *    the road or the berms; translucent-looking ice with a glowing teal core
 *    that pulses slowly and blooms; a soft teal pool of light on the floor
 *    under the bigger ones; up to 3 real teal point lights (High only).
 *  - icicle-cluster.glb (origin at the TOP of the slab, hangs down): under
 *    the tunnel and cavern roofs and under the overhanging wall tops; ice
 *    with a fresnel rim; now and then a sparkling drop falls from a tip
 *    (pooled). In the icicle chamber (the roofed 'obstacles' section) two
 *    icicles over the shoulders shake and drop, purely cosmetic: they land
 *    off the lanes and the sim knows nothing about them (its 'icicle' items
 *    are static fallen icicles, so a real falling hazard would need a sim
 *    change).
 *
 * <CanyonIce path seed /> does everything for a track; the layout and the
 * parts are exported for other uses. All placement is seeded. Instances are
 * distance-culled every 3 frames (one draw per model); Medium draws less far.
 *
 * Kept out of props/index.ts on purpose: it reads the ModelLibrary and
 * Track.tsx's terrain.
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import {
  AdditiveBlending, BufferGeometry, Color, Group, InstancedMesh, Matrix4, PlaneGeometry, PointLight, Quaternion, ShaderMaterial, Vector3,
} from 'three';
import type { Material } from 'three';
import { LOOK_TIME } from '../look/materials';
import { getModel } from '../models/ModelLibrary';
import { frameAt, halfWidthAt, makeFrame, spansOf } from '../trackPath';
import type { SideTerrain, TrackPath } from '../trackPath';
import { BERM_OUT, sideTerrainAt } from '../terrain/glacier';
import { propProfile } from './materials';
import { iceLook } from './iceLook';
import { tunnelCeilingH, tunnelSize } from './Tunnels';
import { rng } from './RockScatter';
import { LodInstances, lodParts } from './lodInstances';
import { PuffPool } from './SnowPuffs';
import type { PropPart } from './types';
import { farMul, lodRange, lodRangeFor } from './lodRanges';

const TEAL = new Color('#4ff3df');

// ------------------------------------------------------------------ materials

/**
 * Crystal: the material rule for the models (translucent ice with
 * transmission on High, fresnel rim, faint cracks, snow on the base), plus a
 * teal core that pulses slowly and blooms.
 */
function crystalMaterial(src: Material): Material {
  return iceLook(src, {
    key: 'ice-crystal', transmission: 0.6, rim: 0.55, cracks: 0.35, crackScale: 0.14,
    uniforms: { uTeal: { value: TEAL } },
    vertexHead: 'varying float vCrSeed;',
    vertex: `
      vec3 crIP = vec3(0.0);
      #ifdef USE_INSTANCING
        crIP = instanceMatrix[3].xyz;
      #endif
      vCrSeed = fract(sin(dot(crIP, vec3(12.9898, 78.233, 37.719))) * 43758.5453);`,
    fragHead: 'uniform vec3 uTeal;\nvarying float vCrSeed;',
    emissive: `
      float pulse = 0.72 + 0.28 * sin(uTime * 1.3 + vCrSeed * 6.283);
      float core = pow(facing, 2.0) * (0.55 + 0.45 * (1.0 - smoothstep(0.1, 1.0, vTlObj.y)));
      totalEmissiveRadiance += uTeal * core * tlIce * 1.7 * pulse;`,
  });
}

/** Icicle: the material rule (translucent ice, bright fresnel rim, faint cracks). */
function icicleMaterial(src: Material): Material {
  return iceLook(src, { key: 'icicle-cluster', transmission: 0.65, rim: 0.9, cracks: 0.25, crackScale: 0.12, gold: false });
}

export function crystalParts(): PropPart[] {
  const m = getModel('ice-crystal-spikes');
  return m.source === 'glb' ? m.parts.map((p) => ({ ...p, material: crystalMaterial(p.material) })) : m.parts;
}
export function icicleParts(): PropPart[] {
  const m = getModel('icicle-cluster');
  return m.source === 'glb' ? m.parts.map((p) => ({ ...p, material: icicleMaterial(p.material) })) : m.parts;
}

// ------------------------------------------------------------------ layout

interface RoofSpec { section: string; h: number; from?: number; to?: number; reach?: number }
interface TerrainZone { from: number; to: number; side: number; terrain: SideTerrain }

/** A side's terrain at s, with the canyon's zone overrides (as the canyon renderer reads it). */
function canyonSide(path: TrackPath, s: number, sgn: number): SideTerrain | undefined {
  const zones = (path.data.canyon?.zones as TerrainZone[] | undefined) ?? [];
  for (const z of zones) if (z.side === sgn && s >= z.from && s < z.to) return z.terrain;
  return sideTerrainAt(path, s, sgn);
}

export interface CanyonIceLayout {
  crystals: Matrix4[];
  /** Index into crystals of the clusters big enough for a glow pool. */
  glowing: number[];
  /** Up to 3 positions for real teal lights (the biggest cavern clusters). */
  lights: Vector3[];
  icicles: Matrix4[];
  /** Two icicles in the icicle chamber that shake and drop (cosmetic). */
  droppers: { top: Vector3; ground: number; q: Quaternion; scale: number }[];
}

const isWall = (t: SideTerrain | undefined) => !!t && (t.type === 'wall' || t.type === 'cavern');

export function canyonIceLayout(path: TrackPath, seed = 1): CanyonIceLayout {
  const r = rng(seed);
  const f = makeFrame();
  const basis = new Matrix4();
  const Y = new Vector3(0, 1, 0);
  const crystals: Matrix4[] = [], icicles: Matrix4[] = [], glowing: number[] = [];
  const cavern: { i: number; p: Vector3; s: number }[] = [];
  const frameQ = (s: number) => {
    frameAt(path, s, f);
    return new Quaternion().setFromRotationMatrix(basis.makeBasis(f.r.clone().negate(), f.u, f.t));
  };
  const at = (lat: number, h: number) => f.p.clone().addScaledVector(f.r, lat).addScaledVector(f.u, h);
  const roofs = (path.data.canyon?.roofs as RoofSpec[] | undefined) ?? [];
  const roofed: [number, number, RoofSpec][] = [];
  for (const rf of roofs) for (const sp of spansOf(path, rf.section as never)) {
    roofed.push([sp.from + (rf.from ?? -4), rf.to !== undefined ? (rf.to >= 0 ? sp.from + rf.to : sp.to + rf.to) : sp.to + 4, rf]);
  }
  const underRoof = (s: number) => roofed.some(([a, b]) => s > a - 2 && s < b + 2);
  const inTunnel = (s: number) => roofed.some(([a, b, rf]) => rf.section !== 'finish' && s > a - 4 && s < b + 4);

  // crystals: at the foot of the walls, and over the cavern floor
  for (let s0 = 25; s0 < path.length + 10; s0 += 5.5) {
    for (const sgn of [-1, 1]) {
      const s = s0 + (r() - 0.5) * 3;
      const t = canyonSide(path, s, sgn);
      if (!isWall(t) || r() > 0.55 || inTunnel(s)) continue;
      const e = BERM_OUT + t!.shoulder;
      const q = frameQ(s);
      const n = r() < 0.3 ? 2 + Math.floor(r() * 2) : 1;
      for (let k = 0; k < n; k++) {
        let sc = 0.5 + 1.5 * Math.pow(r(), 1.4);
        const d = e + 0.15 + r() * 0.6;
        // never reach over the berm: the cluster's near edge stays beyond it
        sc = Math.min(sc, Math.max(0.5, ((d - BERM_OUT - 0.2) / 0.5)));
        const ds = (k - (n - 1) / 2) * 0.9 * sc;
        frameAt(path, s + ds, f);
        const p = at(sgn * (halfWidthAt(s + ds) + d), -0.3);
        const qq = q.clone().multiply(new Quaternion().setFromAxisAngle(Y, r() * Math.PI * 2))
          .multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), (r() - 0.5) * 0.25));
        crystals.push(new Matrix4().compose(p, qq, new Vector3(sc, sc, sc)));
        if (sc > 1.2) glowing.push(crystals.length - 1);
      }
      // the finish cavern: more clusters across its wide floor
      if (t!.type === 'cavern' && r() < 0.8) {
        const sc = 0.8 + 1.2 * r();
        const d = BERM_OUT + 1.2 + sc * 0.5 + r() * Math.max(0, t!.shoulder - 2.5 - sc);
        frameAt(path, s, f);
        const p = at(sgn * (halfWidthAt(s) + d), 0);
        crystals.push(new Matrix4().compose(p, q.clone().multiply(new Quaternion().setFromAxisAngle(Y, r() * 6.283)), new Vector3(sc, sc, sc)));
        if (sc > 1.2) glowing.push(crystals.length - 1);
        cavern.push({ i: crystals.length - 1, p, s: sc });
      }
    }
  }
  // up to 3 real lights at the biggest cavern clusters, spread out
  cavern.sort((a, b) => b.s - a.s);
  const lights: Vector3[] = [];
  for (const c of cavern) {
    if (lights.length >= 3) break;
    if (lights.every((l) => l.distanceTo(c.p) > 18)) lights.push(c.p.clone().add(new Vector3(0, 1.2 * c.s, 0)));
  }

  // icicles under the roofs (rows across the arch)
  const droppers: CanyonIceLayout['droppers'] = [];
  for (const [a, b, rf] of roofed) {
    const reach = rf.reach ?? 6;
    // a roofed stretch other than the finish cavern is a tunnel: <Tunnels> builds its tube and
    // ceiling icicles; here only the droppers, hung from the tube's ceiling
    const tube = rf.section !== 'finish' && !(rf as { cavern?: boolean }).cavern ? tunnelSize({ id: 0, from: a, to: b, style: 'canyon' }) : null;
    for (let s = a + 2; s < b - 2; s += 2.6) {
      const tl = canyonSide(path, s, -1), tr = canyonSide(path, s, 1);
      const w = halfWidthAt(s);
      const xl = -(w + BERM_OUT + (tl?.shoulder ?? 2) + reach), xr = w + BERM_OUT + (tr?.shoulder ?? 2) + reach;
      const q = frameQ(s);
      const n = tube ? 0 : 2 + Math.floor(r() * 2);
      for (let k = 0; k < n; k++) {
        const tt = 0.12 + 0.76 * r();
        const lat = xl + (xr - xl) * tt;
        const h = rf.h * (0.62 + 0.38 * Math.pow(Math.sin(Math.PI * tt), 0.6)) - 0.5;
        const sc = 1.3 + r() * 1.5;
        const p = at(lat, h);
        icicles.push(new Matrix4().compose(p, q.clone().multiply(new Quaternion().setFromAxisAngle(Y, (r() - 0.5) * 0.8 + (r() < 0.5 ? 0 : Math.PI / 2))), new Vector3(sc, sc, sc)));
      }
      // the icicle chamber: two droppers over the shoulders, well clear of the lanes
      if (rf.section === 'obstacles' && droppers.length < 2 && s > a + (b - a) * (droppers.length ? 0.6 : 0.25)) {
        const sgn = droppers.length ? 1 : -1;
        const lat = sgn * (w + BERM_OUT + 0.7);
        const tt = (lat - xl) / (xr - xl);
        const h = tube ? tunnelCeilingH(tube, lat) - 0.3 : rf.h * (0.62 + 0.38 * Math.pow(Math.sin(Math.PI * tt), 0.6)) - 0.5;
        droppers.push({ top: at(lat, h), ground: at(lat, 0).y, q: q.clone(), scale: 1.4 });
      }
    }
  }
  // icicles under the overhanging wall tops (open sky only), along the wall.
  // Where the course passes below (the spiral's lower levels), an icicle whose tip
  // would come within ROAD_CLEAR m of that road surface is left out.
  const ROAD_CLEAR = 4, ICICLE_HANG = 2.5; // hang per unit scale (generous)
  const below: { x: number; y: number; z: number; s: number; w: number }[] = [];
  { const g = makeFrame(); for (let s = 0; s < path.length; s += 2) { frameAt(path, s, g); below.push({ x: g.p.x, y: g.p.y, z: g.p.z, s, w: halfWidthAt(s) + BERM_OUT + 1 }); } }
  const overRoad = (p: Vector3, s: number, hang: number) => below.some((b) => Math.abs(b.s - s) > 25 && b.y < p.y && p.y - hang - b.y < ROAD_CLEAR + 3.2 && Math.hypot(p.x - b.x, p.z - b.z) < b.w + 1);
  for (let s0 = 30; s0 < path.length; s0 += 4.5) {
    for (const sgn of [-1, 1]) {
      const s = s0 + (r() - 0.5) * 2;
      const t = canyonSide(path, s, sgn);
      if (!isWall(t) || underRoof(s) || r() > 0.5) continue;
      const e = BERM_OUT + t!.shoulder;
      const H = t!.height ?? (t!.type === 'cavern' ? 24 : 32);
      const q = frameQ(s);
      const sc = 0.9 + r() * 1.2;
      const p = at(sgn * (halfWidthAt(s) + e + 1.55), H - 0.15);
      if (overRoad(p, s, sc * ICICLE_HANG)) continue;
      icicles.push(new Matrix4().compose(p, q.clone().multiply(new Quaternion().setFromAxisAngle(Y, Math.PI / 2 + (r() - 0.5) * 0.3)), new Vector3(sc, sc, sc)));
    }
  }
  return { crystals, glowing, lights, icicles, droppers };
}

// ------------------------------------------------------------------ crystal glow pools

const POOL_VERT = /* glsl */ `
uniform float uTime;
varying vec2 vUv;
varying float vPulse;
#include <fog_pars_vertex>
void main() {
  vUv = uv;
  vec3 ip = instanceMatrix[3].xyz;
  float seed = fract(sin(dot(ip, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
  vPulse = 0.72 + 0.28 * sin(uTime * 1.3 + seed * 6.283);
  vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;
const POOL_FRAG = /* glsl */ `
uniform vec3 uTeal;
varying vec2 vUv;
varying float vPulse;
#include <fog_pars_fragment>
void main() {
  float a = smoothstep(0.5, 0.0, length(vUv - 0.5)) * 0.4 * vPulse;
  gl_FragColor = vec4(uTeal * a, 1.0);
  #include <fog_fragment>
}`;

let poolMat: ShaderMaterial | null = null;
function poolMaterial(): ShaderMaterial {
  poolMat ??= new ShaderMaterial({
    uniforms: { uTime: LOOK_TIME, uTeal: { value: TEAL.clone() }, fogColor: { value: new Color() }, fogNear: { value: 1 }, fogFar: { value: 1000 }, fogDensity: { value: 0 } },
    vertexShader: POOL_VERT, fragmentShader: POOL_FRAG,
    transparent: true, depthWrite: false, blending: AdditiveBlending, fog: true, toneMapped: false,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  return poolMat;
}
let poolGeo: BufferGeometry | null = null;
function poolGeometry(): BufferGeometry {
  if (!poolGeo) { poolGeo = new PlaneGeometry(2.6, 2.6).rotateX(-Math.PI / 2).translate(0, 0.35, 0); }
  return poolGeo;
}

// ------------------------------------------------------------------ culled instancing

interface Culled { meshes: InstancedMesh[]; mats: Float32Array; count: number }
function culled(parts: { geometry: BufferGeometry; material: Material }[], list: Matrix4[], g: Group, shadow: boolean): Culled {
  const n = Math.max(1, list.length);
  const meshes = parts.map((p) => {
    const m = new InstancedMesh(p.geometry, p.material, n);
    m.count = 0; m.frustumCulled = true; m.castShadow = shadow; m.receiveShadow = true;
    g.add(m);
    return m;
  });
  const mats = new Float32Array(n * 16);
  list.forEach((m, i) => m.toArray(mats, i * 16));
  return { meshes, mats, count: list.length };
}
function cull(c: Culled, cam: Vector3, far: number): void {
  const f2 = far * far;
  const arr = c.meshes[0]!.instanceMatrix.array as Float32Array;
  let k = 0;
  for (let i = 0; i < c.count; i++) {
    const o = i * 16;
    const dx = c.mats[o + 12]! - cam.x, dy = c.mats[o + 13]! - cam.y, dz = c.mats[o + 14]! - cam.z;
    if (dx * dx + dy * dy + dz * dz < f2) { arr.set(c.mats.subarray(o, o + 16), k * 16); k++; }
  }
  for (const m of c.meshes) {
    if (m.instanceMatrix.array !== arr) (m.instanceMatrix.array as Float32Array).set(arr.subarray(0, k * 16));
    m.count = k; m.instanceMatrix.needsUpdate = true;
    m.computeBoundingSphere();
  }
}

// ------------------------------------------------------------------ component

export interface CanyonIceProps {
  path: TrackPath;
  seed?: number;
  /** Draw distances (m) on High (defaults 170 / 170); Medium uses 70 %. Full models within 60 m on High (25 m Medium), textured LODs beyond; crystal shadows within 40 m. */
  crystalFar?: number;
  icicleFar?: number;
}

export function CanyonIce({ path, seed = 1, crystalFar = 170, icicleFar = 170 }: CanyonIceProps) {
  const { camera, size, gl } = useThree();
  const setup = useMemo(() => {
    const L = canyonIceLayout(path, seed);
    const g = new Group();
    const cp = crystalParts(), ip = icicleParts();
    const rc = lodRange('ice-crystal-spikes', 'high'), ri = lodRange('icicle-cluster', 'high');
    const crystals = new LodInstances(g, L.crystals, cp, lodParts(cp, getModel('ice-crystal-spikes-lod1')), { near: rc.near, far: crystalFar, shadow: rc.shadow });
    const icicles = new LodInstances(g, L.icicles, ip, lodParts(ip, getModel('icicle-cluster-lod1')), { near: ri.near, far: icicleFar, shadow: ri.shadow });
    const pools = culled([{ geometry: poolGeometry(), material: poolMaterial() }], L.glowing.map((i) => {
      const m = L.crystals[i]!;
      const p = new Vector3().setFromMatrixPosition(m), q = new Quaternion().setFromRotationMatrix(m), s = new Vector3().setFromMatrixScale(m);
      return new Matrix4().compose(p, q, s);
    }), g, false);
    for (const m of pools.meshes) m.renderOrder = 3;
    // drips: tiny bright drops falling from icicle tips near the camera
    const drips = new PuffPool(48, 2, { fall: new Vector3(0, -7, 0), color: '#f2fdff', rim: '#bdefff', alpha: 1 });
    g.add(drips.points);
    const tips = L.icicles.map((m) => new Vector3(0, -0.75, 0).applyMatrix4(m));
    // the two droppers (their own small instanced mesh) and their shatter puffs
    const dropParts = icicleParts();
    const dropMeshes = dropParts.map((p) => { const m = new InstancedMesh(p.geometry, p.material, 2); m.count = L.droppers.length; m.frustumCulled = false; g.add(m); return m; });
    const shatter = new PuffPool(4, 22, { fall: new Vector3(0.1, -0.8, 0.05), color: '#eefaff', rim: '#9fd8ec', alpha: 0.85 });
    g.add(shatter.points);
    // real teal lights: always present (a constant light count, so no program ever recompiles);
    // Medium just sets their intensity to 0
    const lights = L.lights.map((p) => {
      const l = new PointLight('#4ff3df', 6, 14, 2);
      l.position.copy(p);
      g.add(l);
      return l;
    });
    return { L, g, crystals, icicles, pools, drips, tips, dropMeshes, shatter, lights, tick: 0, nextDrip: 0, r: rng(seed + 5), landed: [false, false] };
  }, [path, seed]);

  useEffect(() => () => { setup.drips.dispose(); setup.shatter.dispose(); setup.crystals.dispose(); setup.icicles.dispose(); }, [setup]);

  const tmp = useMemo(() => ({ m: new Matrix4(), p: new Vector3(), q: new Quaternion(), s: new Vector3(), e: new Quaternion() }), []);
  useFrame(() => {
    const now = LOOK_TIME.value;
    const P = propProfile();
    const high = P.propShader === 'high';
    for (const l of setup.lights) l.intensity = high ? 6 : 0;
    setup.drips.setViewport(size.height, gl.getPixelRatio());
    setup.shatter.setViewport(size.height, gl.getPixelRatio());
    const cam = camera.position;
    if (setup.tick++ % P.lodResortEvery === 0) {
      const k = farMul(P);
      // hero ranges from lodRanges.ts × the profile; the draw distances are this layer's crystalFar / icicleFar × farMul
      const rc = lodRangeFor('ice-crystal-spikes', P), ri = lodRangeFor('icicle-cluster', P);
      setup.crystals.setRanges(rc.near, crystalFar * k, rc.shadow);
      setup.crystals.update(cam);
      setup.icicles.setRanges(ri.near, icicleFar * k, ri.shadow);
      setup.icicles.update(cam);
      cull(setup.pools, cam, crystalFar * k * 0.8);
    }
    // a drop from a random icicle tip within 40 m
    if (now > setup.nextDrip && setup.tips.length) {
      setup.nextDrip = now + (high ? 0.12 : 0.3);
      for (let tries = 0; tries < 6; tries++) {
        const t = setup.tips[Math.floor(setup.r() * setup.tips.length)]!;
        if (t.distanceToSquared(cam) < 40 * 40) {
          setup.drips.emit(t, { count: 1, speed: [0, 0.05], vy: [-0.5, -0.1], size: [0.05, 0.08], jitter: 0.3 });
          break;
        }
      }
    }
    // the droppers: hang, shake, fall, shatter, gone, regrow (a 9 s cycle each, offset)
    setup.L.droppers.forEach((d, i) => {
      const near = d.top.distanceToSquared(cam) < 140 * 140;
      const T = 9, t = ((now + i * 4.3) % T);
      let y = d.top.y, sc = d.scale, show = true;
      tmp.e.identity();
      if (!near || t < 4.2) {
        // hanging
      } else if (t < 5.4) {
        const k = t - 4.2;
        tmp.e.setFromAxisAngle(new Vector3(0, 0, 1), Math.sin(k * 38) * 0.05 * (k / 1.2));
      } else {
        const ft = t - 5.4;
        const fallY = d.top.y - 0.5 * 9.8 * ft * ft;
        const tipY = fallY - 1.0 * d.scale;
        if (tipY > d.ground) { y = fallY; setup.landed[i] = false; }
        else {
          show = false;
          if (!setup.landed[i]) {
            setup.landed[i] = true;
            setup.shatter.emit(new Vector3(d.top.x, d.ground + 0.2, d.top.z), { count: 22, speed: [0.6, 2.4], vy: [0.5, 2.5], size: [0.1, 0.28], spread: 6.283 });
          }
        }
        if (t > T - 1.2) { show = true; y = d.top.y; sc = d.scale * (1 - (T - t) / 1.2); setup.landed[i] = false; }
      }
      tmp.q.copy(d.q).multiply(tmp.e);
      tmp.p.set(d.top.x, y, d.top.z);
      tmp.s.setScalar(show ? Math.max(0.001, sc) : 0);
      tmp.m.compose(tmp.p, tmp.q, tmp.s);
      for (const m of setup.dropMeshes) { m.setMatrixAt(i, tmp.m); m.instanceMatrix.needsUpdate = true; }
    });
  });

  return <primitive object={setup.g} />;
}

