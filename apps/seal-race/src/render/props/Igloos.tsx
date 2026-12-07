/**
 * <Igloos>: the igloo (public/models/igloo.glb, the 'igloo' slot;
 * 1 unit wide, entrance toward +Z, origin at the ground centre), placed near
 * the Glacier Run start and finish with their entrances turned toward the
 * track. Scaled IGLOO_SCALE (3.6 m wide, 3.2 m tall with its flag).
 *
 * All fake light, no real lights (a PointLight costs on every lit material):
 *  - warm interior: the inner faces of the dome (normals pointing in) glow
 *    gold #FFC56B, seen through the doorway, flickering per igloo;
 *  - a soft glow sprite in the doorway and a warm additive pool on the snow
 *    in front (one instanced draw of two quads), flickering in step;
 *  - the teal flag waves in the vertex shader, weighted by distance from its
 *    pole (found on the mesh: the vertices above the dome);
 *  - a faint wisp of steam now and then from the top (pooled; Medium: half).
 * Draws: the shell (instanced), the glow quads (instanced), the steam points.
 *
 * Kept out of props/index.ts on purpose: it reads the ModelLibrary and
 * Track.tsx's terrain.
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import {
  AdditiveBlending, BufferGeometry, Color, Float32BufferAttribute, Group, InstancedMesh, Matrix4, PlaneGeometry, ShaderMaterial, Vector3,
} from 'three';
import type { Material, MeshStandardMaterial, WebGLProgramParametersWithUniforms } from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { LOOK_TIME } from '../look/materials';
import { getModel } from '../models/ModelLibrary';
import { frameMatrix, halfWidthAt } from '../trackPath';
import type { TrackPath } from '../trackPath';
// not from ../Track: the lobby draws igloos, and Track.tsx is the race scene
import { BERM_OUT, sideTerrainAt } from '../terrain/glacier';
import { propQuality } from './materials';
import { rng } from './RockScatter';
import { PuffPool } from './SnowPuffs';
import type { PropPart } from './types';

/** Igloo scale on the track: 3.6 m wide. */
export const IGLOO_SCALE = 3.6;
/** The GLB in its own units. */
export const IGLOO_GLB = { width: 1, height: 0.878, depth: 1.1, domeTop: 0.68, doorHalf: 0.14, doorH: 0.28, front: 0.55 } as const;
const WARM = new Color('#ffc56b');

// shared flicker: a few incommensurate sines, per-igloo phase
const FLICKER = /* glsl */ `
float iglooFlicker(float t, float seed) {
  float ph = seed * 6.283;
  return 0.82 + 0.1 * sin(t * 7.3 + ph) + 0.06 * sin(t * 13.1 + ph * 2.3) + 0.04 * sin(t * 2.1 + ph * 0.7);
}`;

// ------------------------------------------------------------------ shell material

/** Per-vertex flag weight: 0 on the dome and the pole, rising to 1 at the flag's free edge. */
function addFlagWeights(g: BufferGeometry): void {
  const p = g.getAttribute('position');
  const top = IGLOO_GLB.domeTop;
  let poleX = Infinity, poleZ = 0, n = 0, far = 0;
  for (let i = 0; i < p.count; i++) {
    if (p.getY(i) <= top) continue;
    poleX = Math.min(poleX, p.getX(i));
    poleZ += p.getZ(i); n++;
  }
  poleZ = n ? poleZ / n : 0;
  poleX += 0.012;
  for (let i = 0; i < p.count; i++) if (p.getY(i) > top) far = Math.max(far, Math.hypot(p.getX(i) - poleX, p.getZ(i) - poleZ));
  const w = new Float32Array(p.count);
  for (let i = 0; i < p.count; i++) {
    if (p.getY(i) <= top + 0.03) continue;
    const d = Math.hypot(p.getX(i) - poleX, p.getZ(i) - poleZ);
    w[i] = Math.min(1, Math.max(0, (d - 0.015) / Math.max(1e-3, far - 0.015)));
  }
  g.setAttribute('aFlag', new Float32BufferAttribute(w, 1));
}

const shellMats = new WeakMap<Material, Material>();
function shellMaterial(src: Material): Material {
  const hit = shellMats.get(src);
  if (hit) return hit;
  const s0 = src as MeshStandardMaterial;
  if (!s0.isMeshStandardMaterial) return src;
  const m = s0.clone();
  m.name = 'igloo';
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uTime = LOOK_TIME;
    sh.uniforms.uWarm = { value: WARM };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
        uniform float uTime;
        attribute float aFlag;
        varying vec3 vIgPos;
        varying vec3 vIgN;
        varying float vIgSeed;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vec3 igIP = vec3(0.0);
        #ifdef USE_INSTANCING
          igIP = instanceMatrix[3].xyz;
        #endif
        vIgSeed = fract(sin(dot(igIP, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
        vIgPos = position;
        vIgN = normal;
        // the flag waves: a travelling ripple, stronger toward its free edge
        if (aFlag > 0.0) {
          float t = uTime * 4.2 + vIgSeed * 6.283;
          transformed.z += aFlag * (sin(t - aFlag * 4.0) * 0.035 + sin(t * 1.7 - aFlag * 7.0) * 0.012);
          transformed.y += aFlag * sin(t * 0.8 - aFlag * 3.0) * 0.008;
        }`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform float uTime;
        uniform vec3 uWarm;
        varying vec3 vIgPos;
        varying vec3 vIgN;
        varying float vIgSeed;
        ${FLICKER}`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        {
          // inner faces: the normal points toward the dome's centre
          vec3 c = vec3(0.0, 0.25, 0.0);
          float inward = -dot(normalize(vIgN), normalize(vIgPos - c));
          float inside = smoothstep(0.15, 0.55, inward) * (1.0 - smoothstep(${IGLOO_GLB.domeTop.toFixed(2)} - 0.08, ${IGLOO_GLB.domeTop.toFixed(2)}, vIgPos.y));
          // brightest low and toward the door
          float lowW = 1.0 - smoothstep(0.0, 0.5, vIgPos.y);
          totalEmissiveRadiance += uWarm * inside * (0.6 + 0.8 * lowW) * 1.6 * iglooFlicker(uTime, vIgSeed);
          // soft sparkly snow on the outer blocks (view-dependent glitter)
          vec3 V = normalize(vViewPosition);
          vec3 cell = floor(vIgPos * 60.0);
          float h = fract(sin(dot(cell, vec3(17.13, 31.7, 11.9))) * 43758.5);
          vec3 facet = normalize(normal + (vec3(fract(h * 13.1), fract(h * 7.7), fract(h * 3.3)) - 0.5) * 1.2);
          float glint = step(0.975, h) * pow(max(dot(V, facet), 0.0), 24.0) * (0.6 + 0.4 * sin(uTime * 2.5 + h * 40.0));
          totalEmissiveRadiance += vec3(0.88, 0.95, 1.0) * glint * (1.0 - inside) * 1.4;
        }`);
  };
  m.customProgramCacheKey = () => 'igloo-glb';
  shellMats.set(src, m);
  return m;
}

/** The igloo's parts with the glow interior and the waving flag (GLB), or the stand-in. */
export function iglooParts(): PropPart[] {
  const m = getModel('igloo');
  if (m.source !== 'glb') return m.parts;
  return m.parts.map((p) => {
    if (!p.geometry.getAttribute('aFlag')) addFlagWeights(p.geometry);
    return { ...p, material: shellMaterial(p.material) };
  });
}

// ------------------------------------------------------------------ glow quads

const GLOW_VERT = /* glsl */ `
uniform float uTime;
attribute float aKind;
varying vec2 vUv;
varying float vKind;
varying float vFlick;
#include <fog_pars_vertex>
${FLICKER}
void main() {
  vUv = uv;
  vKind = aKind;
  vec3 ip = instanceMatrix[3].xyz;
  float seed = fract(sin(dot(ip, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
  vFlick = iglooFlicker(uTime, seed);
  vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}`;
const GLOW_FRAG = /* glsl */ `
uniform vec3 uWarm;
varying vec2 vUv;
varying float vKind;
varying float vFlick;
#include <fog_pars_fragment>
void main() {
  vec2 d = vUv - 0.5;
  float a;
  if (vKind < 0.5) {
    // doorway: a soft oval of light, brightest low
    float r = length(d * vec2(1.0, 1.35));
    a = smoothstep(0.5, 0.0, r) * (0.75 + 0.25 * (1.0 - vUv.y)) * 1.1;
  } else {
    // snow pool: an elongated soft spot that fades away from the door (vUv.y = 1 at the door)
    float r = length(vec2(d.x * 1.2, (d.y - 0.18) * 0.9));
    a = smoothstep(0.5, 0.0, r) * 0.32;
  }
  vec3 c = uWarm * a * vFlick;
  gl_FragColor = vec4(c, 1.0);
  #include <fog_fragment>
}`;

let glowGeo: BufferGeometry | null = null;
/** Doorway sprite (kind 0) + snow pool (kind 1), in the igloo's unit space. */
function glowGeometry(): BufferGeometry {
  if (glowGeo) return glowGeo;
  const door = new PlaneGeometry(IGLOO_GLB.doorHalf * 2.6, IGLOO_GLB.doorH * 1.25);
  door.translate(0, IGLOO_GLB.doorH * 0.5, IGLOO_GLB.front - 0.06);
  const pool = new PlaneGeometry(0.75, 0.8);
  pool.rotateX(-Math.PI / 2);
  pool.translate(0, 0.012, IGLOO_GLB.front + 0.3);
  const kind = (g: BufferGeometry, k: number) => g.setAttribute('aKind', new Float32BufferAttribute(new Float32Array(g.getAttribute('position').count).fill(k), 1));
  kind(door, 0); kind(pool, 1);
  const g = mergeGeometries([door, pool]);
  if (!g) throw new Error('igloo glow merge failed');
  glowGeo = g;
  return g;
}

let glowMat: ShaderMaterial | null = null;
function glowMaterial(): ShaderMaterial {
  if (glowMat) return glowMat;
  glowMat = new ShaderMaterial({
    uniforms: { uTime: LOOK_TIME, uWarm: { value: new Color('#ffa83c').multiplyScalar(0.95) }, fogColor: { value: new Color() }, fogNear: { value: 1 }, fogFar: { value: 1000 }, fogDensity: { value: 0 } },
    vertexShader: GLOW_VERT, fragmentShader: GLOW_FRAG,
    transparent: true, depthWrite: false, blending: AdditiveBlending, fog: true, toneMapped: false,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  glowMat.name = 'igloo-glow';
  return glowMat;
}

// ------------------------------------------------------------------ placement

export interface IglooAnchor {
  /** Distance along the track (m). */
  s: number;
  /** How many igloos around this anchor (2-4). */
  count: number;
  /** Spread along the track (m, either side of s). */
  spread?: number;
}

/**
 * Igloo matrices around anchors on a track: alternating sides, on the
 * shoulder beyond the berm (only where the shoulder is wide enough for a
 * 3.6 m igloo), entrance turned to the track and a little back toward the
 * oncoming racers. Seeded.
 */
export function iglooLayout(path: TrackPath, anchors: IglooAnchor[], seed = 1): Matrix4[] {
  const r = rng(seed);
  const out: Matrix4[] = [];
  const rad = IGLOO_SCALE * 0.55;
  for (const a of anchors) {
    const spread = a.spread ?? 12;
    let side = r() < 0.5 ? -1 : 1;
    for (let k = 0, tries = 0; k < a.count && tries < a.count * 6; tries++) {
      const s = a.s + (a.count > 1 ? -spread + (2 * spread * (k + r() * 0.6)) / a.count : (r() - 0.5) * spread);
      const sd = side;
      side = -side; // alternate sides
      const shoulder = sideTerrainAt(path, s, sd)?.shoulder ?? 0;
      if (shoulder < rad * 2 + 0.6) continue;
      const d = BERM_OUT + 0.4 + rad + r() * Math.max(0, shoulder - 2 * rad - 1.0);
      const lat = sd * (halfWidthAt(s) + d);
      // entrance (+Z) turned to face the road, and a little back up the track toward the racers
      const yaw = sd * (Math.PI / 2 + 0.35 + r() * 0.3);
      const sc = IGLOO_SCALE * (0.9 + r() * 0.2);
      out.push(frameMatrix(path, s, lat, 0.02, new Vector3(sc, sc, sc), yaw));
      k++;
    }
  }
  return out;
}

/** Default Glacier Run anchors: beside the start pad and just before the finish stands. */
export function glacierIglooAnchors(path: TrackPath, startS: number): IglooAnchor[] {
  return [
    { s: startS + 2, count: 3, spread: 12 },
    { s: path.length - 40, count: 3, spread: 10 },
  ];
}

// ------------------------------------------------------------------ component

export interface IgloosProps {
  /** Igloo world matrices (scale included, e.g. from iglooLayout). */
  placements: Matrix4[];
  /** Steam wisps per igloo per minute (High; Medium: half). */
  steam?: number;
}

export function Igloos({ placements, steam = 14 }: IgloosProps) {
  const { size, gl } = useThree();
  const setup = useMemo(() => {
    const n = Math.max(1, placements.length);
    const g = new Group();
    const shells = iglooParts().map((p) => {
      const m = new InstancedMesh(p.geometry, p.material, n);
      m.count = placements.length;
      placements.forEach((x, i) => m.setMatrixAt(i, x));
      m.castShadow = true;
      m.receiveShadow = true;
      m.computeBoundingSphere();
      g.add(m);
      return m;
    });
    const glow = new InstancedMesh(glowGeometry(), glowMaterial(), n);
    glow.count = placements.length;
    placements.forEach((x, i) => glow.setMatrixAt(i, x));
    glow.computeBoundingSphere();
    glow.renderOrder = 3;
    g.add(glow);
    const pool = new PuffPool(Math.max(4, placements.length * 3), 10, { fall: new Vector3(0.18, 0.55, 0.05), color: '#f7f9fc', rim: '#dfe6ef', alpha: 0.32 });
    g.add(pool.points);
    const tops = placements.map((m) => new Vector3(0, IGLOO_GLB.domeTop - 0.02, -0.05).applyMatrix4(m));
    const r = rng(placements.length * 97 + 3);
    return { g, shells, glow, pool, tops, next: placements.map(() => r() * 4), r };
  }, [placements]);

  useEffect(() => () => setup.pool.dispose(), [setup]);

  useFrame(() => {
    setup.pool.setViewport(size.height, gl.getPixelRatio());
    const now = LOOK_TIME.value;
    const rate = (steam / 60) * (propQuality() === 'high' ? 1 : 0.5);
    if (rate <= 0) return;
    for (let i = 0; i < setup.tops.length; i++) {
      if (now < setup.next[i]!) continue;
      setup.next[i] = now + (0.6 + setup.r() * 0.8) / rate;
      setup.pool.emit(setup.tops[i]!, { count: 6 + Math.floor(setup.r() * 4), speed: [0.02, 0.12], vy: [0.2, 0.45], size: [0.35, 0.8], jitter: 0.35 });
    }
  });

  return <primitive object={setup.g} />;
}
