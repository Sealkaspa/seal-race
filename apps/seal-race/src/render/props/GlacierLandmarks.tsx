/**
 * Glacier Run's landmarks and track furniture from the models (graphics pass), drawn at the placements
 * of glacierLayout.ts (which owns where everything goes and its lane / camera clearance):
 *  - seal statues (glacier-seal-statue: a seal on an ice pedestal): beside the start and a pair at the finish
 *    arch, each with the official Kaspa logo file as a plaque on the pedestal;
 *  - signposts (glacier-signpost) on the banks, their words (the layout's `text`) on one canvas atlas in the
 *    game's font (one draw for every board);
 *  - chevron rows (glacier-arrow-sign) on the outside of the bends, mirrored for left turns;
 *  - fish barrels (glacier-fish-barrel) in groups beside the boost pickups;
 *  - puffins (glacier-puffin) on the fence posts and in small groups by the finish: they look about, hop and
 *    flap now and then, and much more when a seal goes by (all in the vertex shader, per instance);
 *  - a lighthouse (glacier-lighthouse) on a rock headland across the valley, ahead of the chase camera for a long
 *    stretch, its lamp sweeping a soft beam;
 *  - the orca's leap over the fish river (GlacierOrca.tsx).
 * Nothing collides and the sim is untouched. Instanced with distance LOD (LodProp).
 */
import { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import {
  AdditiveBlending, CanvasTexture, Color, ConeGeometry, CylinderGeometry, DoubleSide, Group, Matrix4, Mesh, MeshStandardMaterial, PlaneGeometry,
  Quaternion, SRGBColorSpace, ShaderMaterial, Vector3,
} from 'three';
import type { BufferGeometry, Material, WebGLProgramParametersWithUniforms } from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { getModel } from '../models/ModelLibrary';
import type { TrackPath } from '../trackPath';
import { LOOK_TIME, MAT } from '../look/materials';
import { frameShared } from '../shared';
import { PLAYER_SEAT } from '../../game/loop';
import { LodProp } from './LodProp';
import { GlacierOrca } from './GlacierOrca';
import { freezeStatic } from './freezeStatic';
import { iceLook } from './iceLook';
import { kaspaLogoTexture } from './arch';
import { glacierLayout } from './glacierLayout';
import type { Placement } from './glacierLayout';

/** The official Kaspa logo file (the same file the banners use; drawn as is, never redrawn). */
export const OFFICIAL_LOGO_FILE = 'brand/kaspa-logo-official.png';

const logoMat = new Map<string, MeshStandardMaterial>();
/** The official logo as a lit decal (a plaque or a badge on a model). */
export function officialLogoMaterial(glow = 0): MeshStandardMaterial {
  const key = String(glow);
  let m = logoMat.get(key);
  if (!m) {
    const map = kaspaLogoTexture(OFFICIAL_LOGO_FILE);
    m = new MeshStandardMaterial({
      map, transparent: true, alphaTest: 0.05, roughness: 0.45, metalness: 0,
      emissive: new Color('#ffffff'), emissiveMap: map, emissiveIntensity: glow,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    m.name = 'kaspa-logo-decal';
    logoMat.set(key, m);
  }
  return m;
}

/**
 * The official logo, `sizeUnits` model units across, on each of `mats` (instance matrices), at `local` in model
 * units (centre x, y, z; facing +Z). One merged mesh, one draw.
 */
export function logoDecals(mats: Matrix4[], local: [number, number, number], sizeUnits: number, glow = 0): Mesh | null {
  if (!mats.length) return null;
  const geos: BufferGeometry[] = [];
  for (const m of mats) {
    const g = new PlaneGeometry(sizeUnits, sizeUnits);
    g.translate(local[0], local[1], local[2]);
    g.applyMatrix4(m);
    geos.push(g);
  }
  const merged = mergeGeometries(geos);
  for (const g of geos) g.dispose();
  if (!merged) return null;
  const mesh = new Mesh(merged, officialLogoMaterial(glow));
  mesh.name = 'kaspa-logo-decals';
  mesh.renderOrder = 1;
  return mesh;
}

const Y = new Vector3(0, 1, 0);
/** A layout placement as a world matrix: compose(pos, yaw rotY, uniform scale; `depthScale` on Z only). */
export function placementMatrix(p: Placement, scale = p.scale): Matrix4 {
  return new Matrix4().compose(new Vector3(...p.pos), new Quaternion().setFromAxisAngle(Y, p.rotY), new Vector3(scale, scale, scale * (p.depthScale ?? 1)));
}

// ------------------------------------------------------------------ statues
const STATUE = 'glacier-seal-statue';
/** The pedestal's plaque (model units: centre x, y, front z) and the logo's width there. */
const PLAQUE: [number, number, number] = [0, 0.165, 0.378];
const PLAQUE_D = 0.12;

// ------------------------------------------------------------------ signposts
const SIGNPOST = 'glacier-signpost';
/** The board's face (model units): centre y, front z, and the text area (w x h). */
const BOARD: { y: number; z: number; w: number; h: number } = { y: 0.68, z: 0.078, w: 0.7, h: 0.25 };

const CELL_W = 1024, CELL_H = 360;
const FONT = "ui-rounded, 'SF Pro Rounded', 'Nunito', 'Arial Rounded MT Bold', system-ui, -apple-system, 'Segoe UI', sans-serif";
/** The board words: "FINISH 500 m" reads as FINISH over 500 m; anything else on one line. */
function signLines(text: string): [string, string | undefined] {
  const m = /^FINISH (.+)$/.exec(text);
  return m ? ['FINISH', m[1]] : [text, undefined];
}
function signAtlas(texts: string[]): CanvasTexture {
  const c = document.createElement('canvas');
  c.width = CELL_W;
  c.height = CELL_H * texts.length;
  const g = c.getContext('2d')!;
  texts.forEach((text, i) => {
    const [main, sub] = signLines(text);
    const cy = i * CELL_H + CELL_H / 2;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    const big = sub ? 150 : 170;
    g.font = `900 ${big}px ${FONT}`;
    const fit = Math.min(1, (CELL_W * 0.92) / g.measureText(main).width);
    g.font = `900 ${Math.floor(big * fit)}px ${FONT}`;
    const y1 = sub ? cy - 62 : cy;
    g.lineJoin = 'round';
    g.lineWidth = 16;
    g.strokeStyle = 'rgba(8, 40, 52, 0.55)';
    g.strokeText(main, CELL_W / 2, y1);
    g.fillStyle = '#f6fbfc';
    g.fillText(main, CELL_W / 2, y1);
    if (sub) {
      g.font = `800 112px ${FONT}`;
      g.strokeText(sub, CELL_W / 2, cy + 84);
      g.fillStyle = '#ffd88a';
      g.fillText(sub, CELL_W / 2, cy + 84);
    }
  });
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

// ------------------------------------------------------------------ puffins
const PUFFIN = 'glacier-puffin';
/** Where the player is (world), for the puffins' excitement. */
const puffinPlayer = { value: new Vector3(0, -1e4, 0) };
/**
 * The puffins' life, per instance in the vertex shader (the model is 1 unit tall, its beak toward +Z): now and
 * then a look about (the head turns), a hop and a flutter of the wings; within ~20 m of the player's seal they
 * hop and flap far more often, as if cheering it on.
 */
function puffinLook(src: Material): Material {
  const m = (src as MeshStandardMaterial).clone();
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uTime = LOOK_TIME;
    sh.uniforms.uPlayer = puffinPlayer;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform vec3 uPlayer;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
#ifdef USE_INSTANCING
  vec3 ip = vec3(instanceMatrix[3]);
  float ph = fract(sin(dot(ip.xz, vec2(12.9898, 78.233))) * 43758.5453);
  float tt = uTime + ph * 40.0;
  float near = 1.0 - smoothstep(6.0, 22.0, distance(ip, uPlayer));
  // the head: a look to one side now and then (the upper part turns about the body's axis)
  float look = sin(tt * 0.8) * smoothstep(0.2, 0.7, sin(tt * 0.21 + ph * 6.0)) * 0.7;
  float hw = smoothstep(0.5, 0.75, position.y);
  float cs = cos(look * hw), sn = sin(look * hw);
  transformed.xz = mat2(cs, -sn, sn, cs) * transformed.xz;
  // a hop: rare when alone, quick and often with a seal going by
  float hopGate = max(step(0.9, fract(tt * 0.09)), near);
  transformed.y += abs(sin(tt * (5.0 + near * 4.0))) * (0.06 + near * 0.16) * hopGate;
  // the wings (the body's sides, mid height) flutter out and up
  float wing = smoothstep(0.22, 0.38, abs(position.x)) * smoothstep(0.2, 0.35, position.y) * (1.0 - smoothstep(0.55, 0.7, position.y));
  float flap = sin(tt * 22.0) * (0.25 + 0.75 * near) * max(step(0.93, fract(tt * 0.13 + 0.5)), near);
  transformed.x += sign(position.x) * wing * max(0.0, flap) * 0.12;
  transformed.y += wing * flap * 0.08;
#endif`);
  };
  m.customProgramCacheKey = () => 'glacier-puffin-life';
  return m;
}

// ------------------------------------------------------------------ lighthouse
const LIGHTHOUSE = 'glacier-lighthouse';
/** The lamp, model units. */
const LAMP: [number, number, number] = [0, 0.8, 0];

/**
 * The rock stack under the lighthouse (it stands on a headland across the valley): a tapered, rugged prism from
 * the valley floor (y 0 here) to the lighthouse's base, as wide at the top as the model's footprint.
 */
function headland(width: number, height: number): Mesh | null {
  if (height < 1) return null;
  const top = width * 0.42, bottom = width * 0.42 + height * 0.35;
  const g = new CylinderGeometry(top, bottom, height + 0.6, 9, 6);
  g.translate(0, (height + 0.6) / 2 - 0.6, 0);
  const pos = g.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    if (y > height - 0.7) continue; // keep the top flat under the model
    const k = 1 + 0.16 * Math.sin(x * 0.31 + y * 0.23) * Math.cos(z * 0.27 - y * 0.19);
    pos.setXYZ(i, x * k, y, z * k);
  }
  g.computeVertexNormals();
  const m = new Mesh(g, MAT.rockCliff);
  m.name = 'lighthouse-headland';
  m.receiveShadow = true;
  return m;
}

/** A soft rotating cone of light from the lamp (one additive draw, no depth write). */
function beamMesh(): Mesh {
  const len = 90;
  const g = new ConeGeometry(9, len, 24, 1, true);
  g.translate(0, -len / 2, 0); // apex at the origin, opening along -Y
  g.rotateZ(Math.PI / 2); // opening along +X
  const m = new ShaderMaterial({
    uniforms: { uColor: { value: new Color('#ffe6b0') } },
    transparent: true, depthWrite: false, blending: AdditiveBlending, side: DoubleSide, toneMapped: false,
    vertexShader: /* glsl */ `
      varying float vAlong;
      varying vec3 vN;
      varying vec3 vView;
      void main() {
        vAlong = clamp(position.x / ${len.toFixed(1)}, 0.0, 1.0);
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vN = normalize(normalMatrix * normal);
        vView = normalize(-mv.xyz);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      varying float vAlong;
      varying vec3 vN;
      varying vec3 vView;
      void main() {
        // brightest along the axis as seen (the cone's sides seen edge-on fade), and fading with distance
        float core = pow(max(1.0 - abs(dot(normalize(vN), vView)), 0.0), 1.6);
        float a = 0.11 * (1.0 - core) * pow(max(1.0 - vAlong, 0.0), 1.8);
        gl_FragColor = vec4(uColor * a, 1.0);
      }`,
  });
  const mesh = new Mesh(g, m);
  mesh.name = 'lighthouse-beam';
  mesh.frustumCulled = false;
  return mesh;
}

// ------------------------------------------------------------------ component
const statueLook = (m: Material) => iceLook(m, { key: STATUE, transmission: 0, cracks: 0.1, rim: 0.6 });

export function GlacierLandmarks({ path }: { path: TrackPath }) {
  const built = useMemo(() => {
    const layout = glacierLayout(path);
    const root = new Group();
    root.name = 'glacier-landmarks';
    const own: BufferGeometry[] = [];
    const mats: Material[] = [];
    const has = (n: string) => getModel(n).source === 'glb';
    // statues and their plaques
    const statues = has(STATUE) ? layout.sealStatues.map((p) => placementMatrix(p)) : [];
    const plaque = logoDecals(statues, PLAQUE, PLAQUE_D, 0.15);
    if (plaque) { root.add(plaque); own.push(plaque.geometry); }
    // signposts and their words
    const posts = has(SIGNPOST) ? layout.signposts : [];
    const signs = posts.map((p) => placementMatrix(p));
    if (posts.length) {
      const texts = posts.map((p) => p.text ?? '');
      const atlas = signAtlas(texts);
      const geos = posts.map((_, i) => {
        const g = new PlaneGeometry(BOARD.w, BOARD.h);
        const uv = g.getAttribute('uv');
        for (let k = 0; k < uv.count; k++) uv.setY(k, (texts.length - 1 - i + uv.getY(k)) / texts.length);
        g.translate(0, BOARD.y, BOARD.z);
        g.applyMatrix4(signs[i]!);
        return g;
      });
      const words = new Mesh(mergeGeometries(geos)!, new MeshStandardMaterial({
        map: atlas, transparent: true, alphaTest: 0.04, roughness: 0.6, emissive: new Color('#ffffff'), emissiveMap: atlas, emissiveIntensity: 0.18,
        polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
      }));
      for (const g of geos) g.dispose();
      words.name = 'sign-words';
      words.renderOrder = 1;
      root.add(words);
      own.push(words.geometry);
      mats.push(words.material as Material);
    }
    const chevs = has('glacier-arrow-sign') ? layout.chevrons : [];
    const chevR = chevs.filter((p) => !p.mirror).map((p) => placementMatrix(p));
    const chevL = chevs.filter((p) => p.mirror).map((p) => placementMatrix(p));
    const barrels = has('glacier-fish-barrel') ? layout.fishBarrels.map((p) => placementMatrix(p)) : [];
    const puffins = has(PUFFIN) ? layout.puffins.map((p) => placementMatrix(p)) : [];
    const lh = has(LIGHTHOUSE) ? layout.lighthouse[0] : undefined;
    const lighthouse = lh ? placementMatrix(lh) : null;
    let beam: Mesh | null = null;
    if (lighthouse) {
      beam = beamMesh();
      beam.position.copy(new Vector3(...LAMP).applyMatrix4(lighthouse));
      root.add(beam);
      own.push(beam.geometry);
      mats.push(beam.material as Material);
      // its headland: a rugged stack of rock from the valley floor up under its base
      const stack = headland(lh!.scale, lh!.pos[1] - path.data.floorY);
      if (stack) {
        stack.position.set(lh!.pos[0], path.data.floorY, lh!.pos[2]);
        root.add(stack);
        own.push(stack.geometry);
      }
    }
    freezeStatic(root, (o) => o === beam);
    return { root, own, mats, statues, signs, chevR, chevL, barrels, puffins, lighthouse, beam };
  }, [path]);
  useEffect(() => () => { for (const g of built.own) g.dispose(); for (const m of built.mats) m.dispose(); }, [built]);
  useFrame(({ clock }) => {
    // the beam sweeps slowly round, tilted a little down toward the valley
    if (built.beam) built.beam.rotation.set(0, clock.elapsedTime * 0.45, -0.08, 'YXZ');
    const p = PLAYER_SEAT * 3;
    puffinPlayer.value.set(frameShared.pos[p] ?? 0, frameShared.pos[p + 1] ?? -1e4, frameShared.pos[p + 2] ?? 0);
  });
  return (
    <>
      <primitive object={built.root} />
      {built.statues.length > 0 && <LodProp name={STATUE} matrices={built.statues} near={70} far={600} shadow={45} look={statueLook} />}
      {built.signs.length > 0 && <LodProp name={SIGNPOST} matrices={built.signs} near={45} far={320} shadow={25} />}
      {built.chevR.length > 0 && <LodProp name="glacier-arrow-sign" matrices={built.chevR} near={45} far={320} shadow={20} />}
      {built.chevL.length > 0 && <LodProp name="glacier-arrow-sign" matrices={built.chevL} near={45} far={320} shadow={20} mirror />}
      {built.barrels.length > 0 && <LodProp name="glacier-fish-barrel" matrices={built.barrels} near={30} far={220} shadow={20} />}
      {built.puffins.length > 0 && <LodProp name={PUFFIN} matrices={built.puffins} near={25} far={140} shadow={0} look={puffinLook} />}
      {built.lighthouse && <LodProp name={LIGHTHOUSE} matrices={[built.lighthouse]} near={260} far={3000} shadow={0} />}
      <GlacierOrca path={path} />
    </>
  );
}
