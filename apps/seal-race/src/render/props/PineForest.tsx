/**
 * <PineForest>: every pine on a track, near and far, from the snowy
 * pine (public/models/pine-tree.glb, the 'pine-tree' slot; ~3k tris, origin
 * at the trunk base). The code pine ('pine') is only the fallback.
 *
 * Give it world matrices (position, yaw, uniform scale; scale 1 = a 5.2 m
 * tree, like the code pine; the spec is 0.7-1.6, see pineMatrices()).
 *
 *  - Near (< `switchAt`): the GLB, instanced, swaying in the wind in the
 *    vertex shader (weighted by height, the trunk base stays still, each tree
 *    with its own phase), snow glitter on the snow, sun shadows.
 *  - Far: an impostor. At startup the tree is rendered from 8 angles into a
 *    small atlas (8 x 256 px: albedo + alpha, and object-space normals), then
 *    drawn as one instanced camera-facing quad that blends the two nearest
 *    angles and is lit by the scene's own lights and fog with the baked
 *    normals, so it matches the mesh.
 *  - The switch is a dithered crossfade over `band` metres (screen-door, the
 *    same pattern on both sides), so there is no pop.
 *  - Which trees go to which draw is recomputed every 3 frames: 2 draws in
 *    total. Switch at 80 m (Medium 45); near pines cast the sun shadow only
 *    within PINE_SHADOW_DIST (40 m; Medium 25).
 *
 * Kept out of props/index.ts on purpose: it reads the ModelLibrary.
 */
import { useEffect, useMemo, useState } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import {
  Box3, BufferGeometry, Color, DoubleSide, Float32BufferAttribute, Group, InstancedMesh, LinearFilter, LinearMipmapLinearFilter, Matrix4, Mesh,
  MeshBasicMaterial, MeshStandardMaterial, OrthographicCamera, PlaneGeometry, Scene, ShaderMaterial, Sphere, SRGBColorSpace, Vector3, WebGLRenderTarget,
} from 'three';
import type { Material, Texture, WebGLProgramParametersWithUniforms, WebGLRenderer } from 'three';
import availableGlbs from 'virtual:model-manifest';
import { LOOK_TIME } from '../look/materials';
import { getModel } from '../models/ModelLibrary';
import { snowCapped } from './logGlb';
import { propProfile } from './materials';
import { rng } from './RockScatter';
import type { PropPart } from './types';
import { assetUrl, gltfLoader } from '../assets';

/** Height of a scale-1 pine in metres (the code pine's height; the GLB is scaled to it). */
export const PINE_HEIGHT = 5.2;
/** Crown radius of a scale-1 pine, metres (for snow puffs and spacing). */
export const PINE_RADIUS = 1.5;
const ANGLES = 8;
const TILE = 256;

// ------------------------------------------------------------------ shared GLSL

const DITHER = /* glsl */ `
float pineDither(vec2 p) {
  // 4x4 Bayer, stable on screen
  vec2 q = mod(floor(p), 4.0);
  float i = q.x + q.y * 4.0;
  float b = mod(i * 7.0 + floor(i / 4.0) * 3.0, 16.0);
  return (b + 0.5) / 16.0;
}`;

const fadeUniforms = { uSwitch: { value: 80 }, uBand: { value: 10 } };

// ------------------------------------------------------------------ near: the GLB with sway

/**
 * The tree mesh in float positions with its node transform baked in, scaled
 * so it is PINE_HEIGHT tall with its base at y = 0. Read straight from the
 * GLB (not through the ModelLibrary's flattened copy: that bakes the node
 * transform into the quantised int16 positions, which wrap for this tree
 * whose node lifts it above the unit range).
 */
async function loadPineSource(): Promise<PropPart[] | null> {
  if (!availableGlbs.includes('pine-tree')) return null;
  const loader = gltfLoader();
  const gltf = await loader.loadAsync(assetUrl('models/pine-tree.glb'));
  gltf.scene.updateMatrixWorld(true);
  const parts: PropPart[] = [];
  gltf.scene.traverse((o) => {
    const mesh = o as Mesh;
    if (!mesh.isMesh) return;
    const src = mesh.geometry as BufferGeometry;
    const g = new BufferGeometry();
    for (const [name, a] of Object.entries(src.attributes)) {
      const arr = new Float32Array(a.count * a.itemSize);
      for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) arr[i * a.itemSize + k] = a.getComponent(i, k);
      g.setAttribute(name, new Float32BufferAttribute(arr, a.itemSize));
    }
    if (src.index) g.setIndex(src.index);
    g.applyMatrix4(mesh.matrixWorld);
    parts.push({ geometry: g, material: Array.isArray(mesh.material) ? mesh.material[0]! : mesh.material });
  });
  if (!parts.length) return null;
  const bb = new Box3();
  for (const p of parts) { p.geometry.computeBoundingBox(); bb.union(p.geometry.boundingBox!); }
  const k = PINE_HEIGHT / Math.max(1e-3, bb.max.y - bb.min.y);
  for (const p of parts) { p.geometry.translate(0, -bb.min.y, 0); p.geometry.scale(k, k, k); p.geometry.computeBoundingSphere(); }
  return parts;
}

let pineSource: Promise<PropPart[] | null> | null = null;
/** Loads the pine once (null when the file is missing or broken: the code pine is used). */
export function pineSourceParts(): Promise<PropPart[] | null> {
  pineSource ??= loadPineSource().catch((e) => { console.warn('pine-tree.glb failed to load; using the code pine', e); return null; });
  return pineSource;
}

const SWAY = /* glsl */ `{
  vec3 ip = vec3(0.0);
  #ifdef USE_INSTANCING
    ip = instanceMatrix[3].xyz;
  #endif
  float seed = fract(sin(dot(ip, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
  float h = clamp(position.y / ${PINE_HEIGHT.toFixed(2)}, 0.0, 1.0);
  float ph = seed * 6.283;
  float gust = 0.55 + 0.45 * sin(uTime * 0.37 + ph * 0.7);
  float lean = (sin(uTime * 1.05 + ph) * 0.7 + sin(uTime * 1.9 + ph * 2.1) * 0.3) * gust;
  transformed.xz += vec2(0.8, 0.6) * lean * h * h * 0.11;
  float r = length(position.xz);
  transformed.y += sin(uTime * 3.3 + ph + position.y * 2.0 + r * 3.0) * 0.012 * r * gust;
}`;

const nearMats = new WeakMap<Material, Material>();
function nearMaterial(src: Material): Material {
  const hit = nearMats.get(src);
  if (hit) return hit;
  const m = snowCapped(src, { key: 'pine-glb', base: [1, 1, 1], glitter: 0.8 });
  const snowCompile = m.onBeforeCompile.bind(m);
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms, r: WebGLRenderer) => {
    snowCompile(sh, r);
    sh.uniforms.uTime = LOOK_TIME;
    sh.uniforms.uSwitch = fadeUniforms.uSwitch;
    sh.uniforms.uBand = fadeUniforms.uBand;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform float uSwitch;\nuniform float uBand;\nvarying float vPineFade;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${SWAY}`)
      .replace('#include <fog_vertex>', `#include <fog_vertex>
        {
          vec3 c = vec3(0.0);
          #ifdef USE_INSTANCING
            c = instanceMatrix[3].xyz;
          #endif
          c = (modelMatrix * vec4(c, 1.0)).xyz;
          vPineFade = smoothstep(uSwitch - uBand, uSwitch, distance(c, cameraPosition));
        }`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying float vPineFade;\n${DITHER}`)
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
        if (pineDither(gl_FragCoord.xy) < vPineFade) discard;`);
  };
  m.customProgramCacheKey = () => 'pine-glb-near';
  nearMats.set(src, m);
  return m;
}

/** The near tree parts: the pine with sway + snow glitter, or the code pine when it is missing. */
export function pineNearParts(src: PropPart[] | null): PropPart[] {
  if (!src) return getModel('pine').parts;
  return src.map((p) => ({ ...p, material: nearMaterial(p.material) }));
}

// ------------------------------------------------------------------ far: the impostor atlas

interface Atlas { color: Texture; normal: Texture; width: number; height: number }
let atlas: Atlas | null = null;

/**
 * Bakes the tree into an atlas of ANGLES tiles: tile k shows the tree seen
 * from the direction at angle k * 2pi / ANGLES around +Y (0 = from +Z).
 * Colour is the unlit albedo (lighting happens at draw time), normals are
 * object space packed to 0..1.
 */
function bakeAtlas(gl: WebGLRenderer, parts: PropPart[]): Atlas {
  if (atlas) return atlas;
  const W = PINE_RADIUS * 2.3, H = PINE_HEIGHT * 1.04;
  const w = TILE * ANGLES, h = Math.round(TILE * (H / W));
  const mk = (srgb: boolean) => {
    const rt = new WebGLRenderTarget(w, h, { samples: 4, generateMipmaps: true, minFilter: LinearMipmapLinearFilter, magFilter: LinearFilter });
    if (srgb) rt.texture.colorSpace = SRGBColorSpace;
    return rt;
  };
  const colorRT = mk(true), normalRT = mk(false);
  const scene = new Scene();
  const meshes = parts.map((p) => {
    const src = p.material as MeshStandardMaterial;
    const albedo = new MeshBasicMaterial({ map: src.map ?? null, color: src.color ?? new Color('#ffffff'), vertexColors: !!(src as { vertexColors?: boolean }).vertexColors, side: DoubleSide });
    const normal = new ShaderMaterial({
      side: DoubleSide,
      vertexShader: 'varying vec3 vN; void main() { vN = normal; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: 'varying vec3 vN; void main() { vec3 n = normalize(vN) * (gl_FrontFacing ? 1.0 : -1.0); gl_FragColor = vec4(n * 0.5 + 0.5, 1.0); }',
    });
    const mesh = new Mesh<BufferGeometry, Material>(p.geometry, albedo);
    scene.add(mesh);
    return { mesh, albedo, normal };
  });
  const cam = new OrthographicCamera(-W / 2, W / 2, H, 0, 0.1, 50);
  cam.position.set(0, 0, 20);
  cam.lookAt(0, 0, 0);
  cam.position.y = 0;
  cam.updateMatrixWorld();
  const prevRT = gl.getRenderTarget();
  const prevClear = gl.getClearColor(new Color()).clone();
  const prevAlpha = gl.getClearAlpha();
  const prevAuto = gl.autoClear;
  gl.autoClear = false;
  for (const [rt, which, clear] of [[colorRT, 'albedo', new Color('#2a4d40')], [normalRT, 'normal', new Color(0.5, 0.5, 1)]] as const) {
    gl.setRenderTarget(rt);
    gl.setClearColor(clear, 0);
    gl.clear(true, true, true);
    for (let k = 0; k < ANGLES; k++) {
      // the camera sits at angle k: turn the tree the other way
      for (const m of meshes) { m.mesh.material = which === 'albedo' ? m.albedo : m.normal; m.mesh.rotation.y = -(k * Math.PI * 2) / ANGLES; m.mesh.updateMatrixWorld(); }
      rt.viewport.set(k * TILE, 0, TILE, h);
      rt.scissor.set(k * TILE, 0, TILE, h);
      rt.scissorTest = true;
      gl.setRenderTarget(rt);
      gl.render(scene, cam);
    }
    rt.scissorTest = false;
  }
  // the bake draws with 4x MSAA; keep only single-sample copies (the two MSAA targets were ~54 MB, kept for the page's life)
  const color = singleSample(gl, colorRT), normal = singleSample(gl, normalRT);
  gl.setRenderTarget(prevRT);
  gl.setClearColor(prevClear, prevAlpha);
  gl.autoClear = prevAuto;
  for (const m of meshes) { m.albedo.dispose(); m.normal.dispose(); }
  color.anisotropy = 4;
  atlas = { color, normal, width: W, height: H };
  return atlas;
}

/**
 * Copies a baked (multisampled, already resolved) target's texture texel for texel into a single-sample
 * target without depth (same size, colour space and mip chain), then frees the multisampled target.
 */
function singleSample(gl: WebGLRenderer, src: WebGLRenderTarget): Texture {
  const out = new WebGLRenderTarget(src.width, src.height, { depthBuffer: false, generateMipmaps: true, minFilter: LinearMipmapLinearFilter, magFilter: LinearFilter });
  out.texture.colorSpace = src.texture.colorSpace;
  const mat = new ShaderMaterial({
    uniforms: { tSrc: { value: src.texture } },
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    // sRGB in, sRGB out: the hardware decodes on fetch and encodes on write, so the bytes are unchanged
    fragmentShader: 'uniform sampler2D tSrc; void main() { gl_FragColor = texelFetch(tSrc, ivec2(gl_FragCoord.xy), 0); }',
    depthTest: false, depthWrite: false,
  });
  const quad = new Mesh(new PlaneGeometry(2, 2), mat);
  quad.frustumCulled = false;
  const scene = new Scene();
  scene.add(quad);
  gl.setRenderTarget(out);
  gl.render(scene, new OrthographicCamera(-1, 1, 1, -1, 0, 1));
  quad.geometry.dispose();
  mat.dispose();
  src.dispose();
  return out.texture;
}

let farMat: MeshStandardMaterial | null = null;
function impostorMaterial(a: Atlas): MeshStandardMaterial {
  if (farMat) return farMat;
  const m = new MeshStandardMaterial({ map: a.color, roughness: 0.9, metalness: 0, alphaTest: 0.5, side: DoubleSide });
  m.name = 'pine-impostor';
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uNormalAtlas = { value: a.normal };
    sh.uniforms.uSwitch = fadeUniforms.uSwitch;
    sh.uniforms.uBand = fadeUniforms.uBand;
    sh.uniforms.uTime = LOOK_TIME;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
        uniform float uSwitch;
        uniform float uBand;
        varying vec2 vTileUv;
        varying float vTileA;
        varying float vTileB;
        varying float vTileMix;
        varying vec2 vYaw;
        varying float vPineFade;`)
      .replace('#include <project_vertex>', `
        // camera-facing quad around the tree's vertical axis
        vec3 c = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        float sc = length(instanceMatrix[0].xyz);
        vec3 toCam = cameraPosition - c; toCam.y = 0.0;
        vec3 dir = normalize(toCam + vec3(1e-4, 0.0, 0.0));
        vec3 right = vec3(dir.z, 0.0, -dir.x);
        vec3 world = c + right * position.x * ${a.width.toFixed(3)} * sc + vec3(0.0, 1.0, 0.0) * position.y * ${a.height.toFixed(3)} * sc;
        vec4 mvPosition = viewMatrix * vec4(world, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        // which baked angle: the view direction in the tree's own frame
        float yaw = atan(-instanceMatrix[0].z, instanceMatrix[0].x);
        vYaw = vec2(cos(yaw), sin(yaw));
        vec3 loc = vec3(cos(-yaw) * dir.x + sin(-yaw) * dir.z, 0.0, -sin(-yaw) * dir.x + cos(-yaw) * dir.z);
        float ang = atan(loc.x, loc.z) / ${((Math.PI * 2) / ANGLES).toFixed(6)};
        ang = mod(ang + ${ANGLES}.0, ${ANGLES}.0);
        vTileA = floor(ang);
        vTileB = mod(vTileA + 1.0, ${ANGLES}.0);
        vTileMix = fract(ang);
        vTileUv = vec2(position.x + 0.5, position.y);
        vPineFade = smoothstep(uSwitch - uBand, uSwitch, distance(c, cameraPosition));`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform sampler2D uNormalAtlas;
        varying vec2 vTileUv;
        varying float vTileA;
        varying float vTileB;
        varying float vTileMix;
        varying vec2 vYaw;
        varying float vPineFade;
        vec2 pineTile(float k) { return vec2((k + vTileUv.x) / ${ANGLES}.0, vTileUv.y); }
        ${DITHER}`)
      .replace('#include <map_fragment>', `
        vec4 ta = texture2D(map, pineTile(vTileA));
        vec4 tb = texture2D(map, pineTile(vTileB));
        vec4 texel = mix(ta, tb, vTileMix);
        diffuseColor *= texel;
        if (pineDither(gl_FragCoord.xy) >= vPineFade) discard;`)
      .replace('#include <normal_fragment_begin>', `
        float faceDirection = 1.0;
        vec3 na = texture2D(uNormalAtlas, pineTile(vTileA)).xyz;
        vec3 nb = texture2D(uNormalAtlas, pineTile(vTileB)).xyz;
        vec3 on = normalize(mix(na, nb, vTileMix) * 2.0 - 1.0);
        // object space -> world (the tree's yaw) -> view
        vec3 wn = vec3(vYaw.x * on.x + vYaw.y * on.z, on.y, -vYaw.y * on.x + vYaw.x * on.z);
        vec3 normal = normalize((viewMatrix * vec4(wn, 0.0)).xyz);
        vec3 nonPerturbedNormal = normal;`);
  };
  m.customProgramCacheKey = () => 'pine-impostor';
  farMat = m;
  return m;
}

// ------------------------------------------------------------------ placement helper

/**
 * Seeded forest matrices: `count` trees at the given candidate positions
 * (any order), each with a random yaw and a 0.7-1.6 scale (spec).
 */
export function pineMatrices(positions: Vector3[], seed = 1, scale: [number, number] = [0.7, 1.6]): Matrix4[] {
  const r = rng(seed);
  return positions.map((p) => {
    const s = scale[0] + (scale[1] - scale[0]) * r();
    const yaw = r() * Math.PI * 2;
    return new Matrix4().makeRotationY(yaw).scale(new Vector3(s, s, s)).setPosition(p);
  });
}

// ------------------------------------------------------------------ component

export interface PineForestProps {
  /** World matrices (position, yaw, uniform scale; 1 = a 5.2 m tree). */
  trees: Matrix4[];
  /** Near/impostor switch distance (m, default 80) and crossfade band; Medium uses 45 m. */
  switchAt?: number;
  band?: number;
  /** Beyond this, trees are not drawn at all. */
  far?: number;
}

/** Near pines cast sun shadows only within this distance (m). */
export const PINE_SHADOW_DIST = 40;

export function PineForest({ trees, switchAt = 80, band = 10, far = 900 }: PineForestProps) {
  const gl = useThree((s) => s.gl);
  const camera = useThree((s) => s.camera);
  const [src, setSrc] = useState<PropPart[] | null | undefined>(undefined);
  useEffect(() => { let live = true; void pineSourceParts().then((p) => { if (live) setSrc(p); }); return () => { live = false; }; }, []);
  const setup = useMemo(() => {
    if (src === undefined) return null;
    const n = Math.max(1, trees.length);
    const near = pineNearParts(src);
    const a = bakeAtlas(gl, near);
    const g = new Group();
    // two near sets: within PINE_SHADOW_DIST they cast the sun shadow, beyond it they do not
    const mk = (shadow: boolean) => near.map((p) => {
      const m = new InstancedMesh(p.geometry, p.material, n);
      m.count = 0; m.frustumCulled = true; m.castShadow = shadow; m.receiveShadow = true;
      g.add(m);
      return m;
    });
    const nearCast = mk(true), nearFlat = mk(false);
    const quad = new PlaneGeometry(1, 1).translate(0, 0.5, 0);
    // the quad is expanded in the shader: give it the billboard's true bounds so frustum culling is right
    quad.boundingSphere = new Sphere(new Vector3(0, a.height / 2, 0), Math.hypot(a.width / 2, a.height / 2));
    const imp = new InstancedMesh(quad, impostorMaterial(a), n);
    imp.count = 0; imp.frustumCulled = true; imp.receiveShadow = false;
    g.add(imp);
    const mats = new Float32Array(n * 16);
    trees.forEach((m, i) => m.toArray(mats, i * 16));
    return { g, nearCast, nearFlat, imp, mats, tick: 0 };
  }, [trees, gl, src]);

  useEffect(() => () => { if (setup) for (const m of [...setup.nearCast, ...setup.nearFlat, setup.imp]) m.dispose(); }, [setup]);

  useFrame(() => {
    if (!setup) return;
    const P = propProfile();
    const high = P.lodTable === 'high' && P.lodScale >= 1;
    // Low: impostors from 30 m and the forest drawn to farScale × far (the fog hides the edge)
    const low = P.lodTable === 'high' && P.lodScale < 1;
    const sw = high ? switchAt : Math.min(switchAt, low ? 30 : 45);
    const shadow = P.shadowMap <= 0 ? 0 : high ? PINE_SHADOW_DIST : 25;
    fadeUniforms.uSwitch.value = sw;
    fadeUniforms.uBand.value = band;
    if (setup.tick++ % P.lodResortEvery !== 0) return;
    const cx = camera.position.x, cy = camera.position.y, cz = camera.position.z;
    const nearMax = sw * sw, castMax = shadow * shadow, farMin = (sw - band) * (sw - band), farMax = (low ? far * P.farScale : far) ** 2;
    const ca = setup.nearCast[0]!.instanceMatrix.array as Float32Array;
    const fl = setup.nearFlat[0]!.instanceMatrix.array as Float32Array;
    const fa = setup.imp.instanceMatrix.array as Float32Array;
    let a = 0, f = 0, b = 0;
    for (let i = 0; i < trees.length; i++) {
      const o = i * 16;
      const dx = setup.mats[o + 12]! - cx, dy = setup.mats[o + 13]! - cy, dz = setup.mats[o + 14]! - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < castMax) { ca.set(setup.mats.subarray(o, o + 16), a * 16); a++; }
      else if (d2 < nearMax) { fl.set(setup.mats.subarray(o, o + 16), f * 16); f++; }
      if (d2 > farMin && d2 < farMax) { fa.set(setup.mats.subarray(o, o + 16), b * 16); b++; }
    }
    for (const [ms, arr, k] of [[setup.nearCast, ca, a], [setup.nearFlat, fl, f]] as const) {
      for (const m of ms) {
        if (m.instanceMatrix.array !== arr) (m.instanceMatrix.array as Float32Array).set(arr.subarray(0, k * 16));
        m.count = k; m.instanceMatrix.needsUpdate = true; m.computeBoundingSphere();
      }
    }
    setup.imp.count = b; setup.imp.instanceMatrix.needsUpdate = true; setup.imp.computeBoundingSphere();
  });

  return setup ? <primitive object={setup.g} /> : null;
}
