/**
 * <Trophy>: the gold trophy (public/models/gold-trophy.glb, the
 * 'gold-trophy' slot; 1.22 units tall, origin at the base centre) for the
 * victory moment and the results podium.
 *
 *  - Material: polished metallic gold #FFC56B with the band in teal #70C7BA
 *    (both picked from the GLB's own texture colours), and a soft light sweep
 *    that runs across the gold every few seconds (shader).
 *  - The real Kaspa logo file as a crisp decal on the blank plaque at the
 *    front of the base (trophyWithLogo; never redrawn).
 *  - A pedestal (pale stone, gold rims), the trophy turning slowly on it,
 *    and twinkling gold/white sparkles around it (one Points draw).
 *
 * Kept out of props/index.ts on purpose: it reads the ModelLibrary.
 */
import { useEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import {
  AdditiveBlending, Box3, BufferAttribute, BufferGeometry, Color, Group, Mesh, Points, ShaderMaterial, Vector3,
} from 'three';
import type { Material, MeshStandardMaterial, WebGLProgramParametersWithUniforms } from 'three';
import { LOOK_TIME } from '../look/materials';
import { getModel, isLibraryGeometry, loadModels } from '../models/ModelLibrary';
import availableGlbs from 'virtual:model-manifest';

/** The trophy's CLOSE tier (lobby, podium). */
const TROPHY_CLOSE = 'gold-trophy-close';
import { trophyWithLogo } from './coming';
import { C, lathe, merge, mix, paint } from './geo';
import { propMaterial } from './materials';
import { rng } from './RockScatter';
import type { PropPart } from './types';

/** The GLB's height in its own units. */
export const TROPHY_GLB = { height: 1.22, plaqueY: [0.088, 0.182] as [number, number], plaqueHalfX: 0.1 } as const;
/** Pedestal height (m, at scale 1). */
export const TROPHY_PEDESTAL_H = 0.42;

const GOLD = new Color('#ffc56b');
/** The trophy plaque's logo file. */
export const TROPHY_LOGO = 'brand/kaspa-logo-official.png';
const TEAL = new Color('#70c7ba');

const mats = new WeakMap<Material, Material>();
function trophyMaterial(src: Material): Material {
  const hit = mats.get(src);
  if (hit) return hit;
  const s0 = src as MeshStandardMaterial;
  if (!s0.isMeshStandardMaterial) return src;
  const m = s0.clone();
  m.name = 'trophy';
  m.envMapIntensity = 1.4;
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uTime = LOOK_TIME;
    sh.uniforms.uGold = { value: GOLD };
    sh.uniforms.uTeal = { value: TEAL };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vTrObj;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvTrObj = position;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform float uTime;
        uniform vec3 uGold;
        uniform vec3 uTeal;
        varying vec3 vTrObj;
        float trGold = 0.0;
        float trTeal = 0.0;`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        {
          vec3 c = diffuseColor.rgb;
          trTeal = smoothstep(0.04, 0.14, min(c.g, c.b) - c.r);
          trGold = smoothstep(0.05, 0.18, min(c.r, c.g) - c.b) * (1.0 - trTeal);
          // keep the painted shading, recoloured to the brand gold and teal
          float lum = dot(c, vec3(0.299, 0.587, 0.114));
          diffuseColor.rgb = mix(diffuseColor.rgb, uGold * (0.78 + lum * 0.45), trGold);
          diffuseColor.rgb = mix(diffuseColor.rgb, uTeal * (0.6 + lum * 0.6), trTeal);
          roughnessFactor = mix(roughnessFactor, 0.25, trGold);
          roughnessFactor = mix(roughnessFactor, 0.28, trTeal);
        }`)
      .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
        metalnessFactor = mix(metalnessFactor, 0.95, trGold);
        metalnessFactor = mix(metalnessFactor, 0.25, trTeal);`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        {
          // a diagonal light sweep across the gold every ~4.5 s
          float u = vTrObj.y * 0.9 + vTrObj.x * 0.6;
          float phase = mod(uTime * 0.45, 2.0) * 1.6 - 0.4;
          float band = smoothstep(0.06, 0.0, abs(u - phase));
          totalEmissiveRadiance += vec3(1.0, 0.9, 0.65) * band * trGold * 1.0;
          totalEmissiveRadiance += uTeal * trTeal * 0.12;
        }`);
  };
  m.customProgramCacheKey = () => 'trophy-glb';
  mats.set(src, m);
  return m;
}

/** The trophy parts (GLB recoloured + logo decal on the plaque), or the stand-in cup. */
export function trophyParts(maxAnisotropy = 8, model = 'gold-trophy'): PropPart[] {
  const m = getModel(model);
  if (m.source !== 'glb') return m.parts;
  const parts = m.parts.map((p) => ({ ...p, material: trophyMaterial(p.material) }));
  // the plaque: the front of the upper base block; its face z measured on the mesh
  const [y0, y1] = TROPHY_GLB.plaqueY;
  let z = -Infinity;
  for (const p of m.parts) {
    const pos = p.geometry.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      if (y > y0 && y < y1 && Math.abs(pos.getX(i)) < TROPHY_GLB.plaqueHalfX * 0.8) z = Math.max(z, pos.getZ(i));
    }
  }
  const box = new Box3(new Vector3(-TROPHY_GLB.plaqueHalfX, y0, z - 0.02), new Vector3(TROPHY_GLB.plaqueHalfX, y1, z));
  // the plain official logo: a full-bleed disc, so no margin to crop
  return trophyWithLogo(parts, maxAnisotropy, { box, fill: 0.95, logoPath: TROPHY_LOGO, crop: 0 });
}

/** Pedestal: a pale stone drum with gold rims, radius 0.42, height TROPHY_PEDESTAL_H (scale 1). */
export function pedestalParts(): PropPart[] {
  const H = TROPHY_PEDESTAL_H;
  const stone = lathe([[0, 0], [0.46, 0], [0.47, 0.04], [0.42, 0.07], [0.38, 0.1], [0.36, H - 0.08], [0.4, H - 0.05], [0.41, H], [0, H]], 40);
  paint(stone, (p) => mix(C('#e9e4dc'), C('#fbf8f2'), p.y / H));
  const rims: BufferGeometry[] = [];
  for (const [r, y, h] of [[0.385, 0.1, 0.03], [0.375, H - 0.1, 0.03]] as const) {
    const ring = lathe([[r, y], [r + 0.025, y + 0.005], [r + 0.025, y + h - 0.005], [r, y + h]], 40);
    rims.push(paint(ring, '#f2c35c'));
  }
  return [
    { name: 'pedestal', geometry: merge([stone]), material: propMaterial('stone') },
    { name: 'rims', geometry: merge(rims), material: propMaterial('gold') },
  ];
}

const SPARK_VERT = /* glsl */ `
uniform float uTime;
uniform float uPx;
attribute vec4 aSpark; // phase, speed, radius, size
varying float vTw;
varying float vGold;
void main() {
  float a = aSpark.x * 6.283 + uTime * aSpark.y;
  vec3 p = vec3(cos(a) * aSpark.z, position.y + sin(uTime * 0.7 + aSpark.x * 9.0) * 0.06, sin(a) * aSpark.z);
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  vTw = pow(max(0.0, sin(uTime * (2.0 + aSpark.y * 3.0) + aSpark.x * 40.0)), 6.0);
  vGold = step(0.45, fract(aSpark.x * 7.3));
  gl_PointSize = aSpark.w * uPx / max(0.3, -mv.z) * (0.4 + vTw);
}`;
const SPARK_FRAG = /* glsl */ `
varying float vTw;
varying float vGold;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  // four-point star: a bright core and two thin rays
  float core = smoothstep(0.22, 0.0, length(d));
  float rays = max(smoothstep(0.05, 0.0, abs(d.x)) * smoothstep(0.5, 0.0, abs(d.y)), smoothstep(0.05, 0.0, abs(d.y)) * smoothstep(0.5, 0.0, abs(d.x)));
  float a = (core + rays * 0.8) * vTw;
  if (a < 0.01) discard;
  vec3 c = mix(vec3(1.0, 0.97, 0.9), vec3(1.0, 0.8, 0.42), vGold) * 2.2;
  gl_FragColor = vec4(c * a, 1.0);
}`;

function sparkles(n: number, seed: number): Points {
  const r = rng(seed);
  const pos = new Float32Array(n * 3), sp = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    pos[i * 3 + 1] = TROPHY_PEDESTAL_H + 0.15 + r() * 1.25;
    sp[i * 4] = r(); sp[i * 4 + 1] = (0.2 + r() * 0.4) * (r() < 0.5 ? -1 : 1); sp[i * 4 + 2] = 0.35 + r() * 0.45; sp[i * 4 + 3] = 0.05 + r() * 0.07;
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(pos, 3));
  g.setAttribute('aSpark', new BufferAttribute(sp, 4));
  const m = new ShaderMaterial({
    uniforms: { uTime: LOOK_TIME, uPx: { value: 800 } }, vertexShader: SPARK_VERT, fragmentShader: SPARK_FRAG,
    transparent: true, depthWrite: false, blending: AdditiveBlending, toneMapped: false,
  });
  const pts = new Points(g, m);
  pts.frustumCulled = false;
  pts.renderOrder = 5;
  return pts;
}

export interface TrophyProps {
  position?: [number, number, number];
  /** Facing (radians) when the spin is off; the spin adds to it. */
  yaw?: number;
  /** Overall scale: 1 = trophy 1.22 m on a 0.42 m pedestal. */
  scale?: number;
  /** Turntable speed (rad/s), 0 to stop. */
  spin?: number;
  /** Draw the pedestal (off when it stands on something else, e.g. the podium block). */
  pedestal?: boolean;
  visible?: boolean;
  /**
   * Swap to the CLOSE tier (gold-trophy-close.glb, ~40k tris, 2048 colour) once it has loaded
   * (lazily, on mount): the lobby and the podium only.
   */
  close?: boolean;
}

export function Trophy({ position = [0, 0, 0], yaw = 0, scale = 0.9, spin = 0.45, pedestal = true, visible = true, close = false }: TrophyProps) {
  const { gl, size } = useThree();
  const built = useMemo(() => {
    const root = new Group();
    const turn = new Group();
    turn.position.y = pedestal ? TROPHY_PEDESTAL_H : 0;
    for (const p of trophyParts(gl.capabilities.getMaxAnisotropy())) {
      const m = new Mesh(p.geometry, p.material);
      m.castShadow = p.name !== 'logo';
      if (p.name === 'logo') m.renderOrder = 2;
      turn.add(m);
    }
    root.add(turn);
    if (pedestal) for (const p of pedestalParts()) { const m = new Mesh(p.geometry, p.material); m.castShadow = true; m.receiveShadow = true; root.add(m); }
    const sp = sparkles(36, 9);
    root.add(sp);
    return { root, turn, sp };
  }, [gl, pedestal]);
  useEffect(() => () => {
    built.sp.geometry.dispose();
    (built.sp.material as ShaderMaterial).dispose();
    // the logo plaque and the merged pedestal are made per mount (the model library's geometry stays)
    built.root.traverse((o) => {
      const g = (o as Mesh).geometry;
      if (g && o !== built.sp && !isLibraryGeometry(g)) g.dispose();
    });
  }, [built]);
  // CLOSE tier: replace the trophy's meshes once the higher-detail file is in (same space and names)
  useEffect(() => {
    if (!close || !availableGlbs.includes(TROPHY_CLOSE)) return;
    let live = true;
    void loadModels([TROPHY_CLOSE]).then(() => {
      if (!live || getModel(TROPHY_CLOSE).source !== 'glb') return;
      for (const m of [...built.turn.children]) built.turn.remove(m);
      for (const p of trophyParts(gl.capabilities.getMaxAnisotropy(), TROPHY_CLOSE)) {
        const m = new Mesh(p.geometry, p.material);
        m.castShadow = p.name !== 'logo';
        if (p.name === 'logo') m.renderOrder = 2;
        built.turn.add(m);
      }
    });
    return () => { live = false; };
  }, [close, built, gl]);
  const t0 = useRef(0);
  useFrame((_, dt) => {
    t0.current += dt;
    built.turn.rotation.y = yaw + t0.current * spin;
    (built.sp.material as ShaderMaterial).uniforms.uPx!.value = size.height * gl.getPixelRatio() * 0.9;
  });
  return <primitive object={built.root} position={position} scale={scale} visible={visible} />;
}
