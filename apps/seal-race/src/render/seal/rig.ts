/**
 * The seal rig: the final seal, skinned at build time.
 *
 * scripts/build-seal.mjs turns Seal_3D_FINAL.glb into two skinned files with
 * one 8-bone skeleton (root, spine, chest, head, flipper.L/R, tail, tailTip;
 * every bone with an identity rest rotation, so pose angles are in model
 * axes):
 *   public/models/seal.glb       hero LOD (~16k tris, colour + roughness maps)
 *   public/models/seal-lod1.glb  far LOD (~2.5k tris, no textures, same UVs)
 * Both are in metres, upright (the source's sitting pose) SEAL_HEIGHT tall,
 * nose toward +Z, origin on the ground under the body.
 *
 * Here we load them, keep the geometry and the inverse bind matrices, and
 * give every seal its own bone hierarchy that drives both LOD meshes. The
 * skin material is shared by all seals; a per-seal tint (player colours and
 * skins) recolours only the teal body: the mask is computed per pixel from
 * the colour map's hue, so the face, eyes, nose and cream belly keep their
 * colours.
 *
 * The poses (C-sheets) and their blending live in poses.ts.
 */
import { Bone, Color, Float32BufferAttribute, Group, Matrix4, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, Skeleton, SkinnedMesh, Sphere, Vector2, Vector3, Vector4 } from 'three';
import type { BufferGeometry, ColorRepresentation, Material, Texture, WebGLProgramParametersWithUniforms, WebGLRenderer } from 'three';
import type { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import availableGlbs from 'virtual:model-manifest';
import { lookPatch } from '../look/materials';
import { assetUrl, gltfLoader } from '../assets';
import { fitOf, toGameSpace } from './cosmetics';

/** Upright height in metres (lying on its belly the seal is ~1.6 m long). */
export const SEAL_HEIGHT = 1.25;

/** Joint order of the GLB skin (scripts/seal-skin.mjs). */
export const BONE_NAMES = ['root', 'spine', 'chest', 'head', 'flipper.L', 'flipper.R', 'tail', 'tailTip'] as const;
export type BoneName = (typeof BONE_NAMES)[number];
const PARENT: Record<BoneName, BoneName | null> = {
  root: null, spine: 'root', chest: 'spine', head: 'chest', 'flipper.L': 'chest', 'flipper.R': 'chest', tail: 'spine', tailTip: 'tail',
};

// ------------------------------------------------------------------ material
/** Luminance of the texture's own teal (linear), so a tint keeps the painted shading. */
const TEAL_LUM = 0.46;

/**
 * Where the painted eyes are (rest space, metres; measured with the seal lab's
 * labEyes()): x = centre |x|, y = centre y, z = rx, w = ry; and the lid colour
 * (linear, the teal skin around the eyes). Shared objects, so the lab can tune them live.
 */
export const SEAL_FACE_U = {
  uSealEye: { value: new Vector4(0.14, 1.04, 0.068, 0.058) },
  uSealEyeZ: { value: 0.2 },
  uSealLid: { value: new Color('#73c9bd') },
  uSealBrow: { value: new Color('#24475a') },
};

/**
 * Boost face (C4b): narrowed, determined eyes. Inside each painted eye a skin
 * coloured lid comes down from the top, lower at the inner corner, with a dark
 * edge, and a short dark brow slants down toward the middle above it. Drawn in
 * rest space (aSealRest), so it follows the head in any pose.
 */
const FACE_FRAG = /* glsl */ `
  if (uSealFace.x > 0.001 && vSealRest.z > uSealEyeZ) {
    float f = uSealFace.x;
    float sx = abs(vSealRest.x);
    vec2 d = vec2((sx - uSealEye.x) / uSealEye.z, (vSealRest.y - uSealEye.y) / uSealEye.w);
    // + toward the outer corner
    float inner = -d.x;
    float inEye = 1.0 - smoothstep(1.0, 1.25, length(d));
    float lid = mix(1.3, 0.1 - 0.4 * inner, f);
    float cover = smoothstep(lid - 0.07, lid + 0.07, d.y) * inEye;
    vec3 lidC = uSealLid;
    if (uSealTint.a > 0.0) lidC = mix(lidC, uSealTint.rgb * (dot(lidC, vec3(0.2126, 0.7152, 0.0722)) / ${TEAL_LUM.toFixed(3)}), min(uSealTint.a, 1.0));
    diffuseColor.rgb = mix(diffuseColor.rgb, lidC, cover);
    float edge = (1.0 - smoothstep(0.05, 0.16, abs(d.y - lid))) * inEye;
    diffuseColor.rgb = mix(diffuseColor.rgb, uSealBrow, edge * f);
    // brow: a short stroke above the eye, its inner end lower
    float by = d.y - (1.3 - 0.5 * inner);
    float brow = (1.0 - smoothstep(0.13, 0.26, abs(by))) * (1.0 - smoothstep(0.6, 0.85, abs(d.x + 0.15)));
    diffuseColor.rgb = mix(diffuseColor.rgb, uSealBrow, brow * smoothstep(0.3, 0.8, f));
  }
`;


const NOISE_GLSL = /* glsl */ `
float sealHash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float sealNoise(vec3 x) {
  vec3 i = floor(x); vec3 f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(sealHash(i), sealHash(i + vec3(1, 0, 0)), f.x), mix(sealHash(i + vec3(0, 1, 0)), sealHash(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(sealHash(i + vec3(0, 0, 1)), sealHash(i + vec3(1, 0, 1)), f.x), mix(sealHash(i + vec3(0, 1, 1)), sealHash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float sealFbm(vec3 p) { float v = 0.0, a = 0.5; for (int k = 0; k < 4; k++) { v += a * sealNoise(p); p *= 2.03; a *= 0.5; } return v; }
`;

/**
 * Wet skin (graphics pass): the clear coat is broken into wet streaks running along the body (glossier, sharper)
 * and damp patches between them (duller), so the seal reads as a wet animal instead of one smooth plastic shell.
 * The colours are untouched.
 */
const WET_FRAG = /* glsl */ `
float sealWet = smoothstep(0.38, 0.72, sealNoise(vSealObj * vec3(9.0, 9.0, 2.4) + 3.1)) * 0.7 + 0.3 * sealNoise(vSealObj * 23.0);
#ifdef USE_CLEARCOAT
  material.clearcoat *= mix(0.9, 1.0, sealWet);
  material.clearcoatRoughness = clamp(material.clearcoatRoughness * mix(1.15, 0.85, sealWet), 0.02, 1.0);
#endif
`;

/**
 * Edge glow and wet sheen (graphics pass): a soft cool light around the silhouette, so the seal separates from
 * white snow, and broken sky glints in the wet streaks. Added light only: the body colours stay as they are.
 */
const EDGE_FRAG = /* glsl */ `
{
  vec3 sV = normalize(vViewPosition);
  float sNdv = saturate(dot(normal, sV));
  float sEdge = pow(1.0 - sNdv, 2.6);
  outgoingLight += vec3(0.55, 0.86, 1.0) * sEdge * 0.05;
  vec3 sR = reflect(-sV, normal);
  float sSky = pow(saturate(sR.y * 0.6 + 0.45), 10.0);
  outgoingLight += vec3(1.0, 0.98, 0.94) * sSky * smoothstep(0.55, 0.9, sealWet) * (0.25 + 0.5 * (1.0 - sNdv)) * 0.16;
}
`;

/** The galaxy skin's swatch colour: setTint() with exactly this hex switches the body to the galaxy shader. */
export const GALAXY_HEX = '#1b0f4a';

const TINT_FRAG = /* glsl */ `
vec3 sealGlow = vec3(0.0);
#ifdef USE_MAP
  if (uSealTint.a > 0.0) {
    vec3 c = diffuseColor.rgb;
    vec3 s = pow(max(c, vec3(0.0)), vec3(1.0 / 2.2));
    float mx = max(s.r, max(s.g, s.b));
    float mn = min(s.r, min(s.g, s.b));
    float sat = (mx - mn) / max(mx, 1e-4);
    // body mask: the teal skin (green and blue well above red, bright and saturated);
    // the cream belly and muzzle, the dark eyes, nose and brows stay as painted
    float body = smoothstep(0.12, 0.24, sat) * smoothstep(0.32, 0.46, mx) * smoothstep(0.03, 0.1, min(s.g, s.b) - s.r);
    float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
    if (uSealTint.a > 1.5) {
      // GALAXY skin (shop): a nebula fixed to the body, stars that glow and twinkle with the view
      vec3 gp = vSealObj * 2.2;
      float n1 = sealFbm(gp);
      float n2 = sealFbm(gp * 1.7 + vec3(4.1, 1.7, 8.3));
      float n3 = sealFbm(gp * 3.1 - vec3(2.3, 5.9, 1.1));
      // deep space, a violet arm, hot magenta clouds and thin cyan wisps
      vec3 neb = vec3(0.006, 0.004, 0.03);
      neb = mix(neb, vec3(0.20, 0.03, 0.55), smoothstep(0.40, 0.72, n1));
      neb = mix(neb, vec3(1.00, 0.16, 0.62), pow(smoothstep(0.52, 0.80, n2), 1.6) * 0.85);
      neb = mix(neb, vec3(0.10, 0.85, 1.00), pow(smoothstep(0.60, 0.86, n3), 2.0) * 0.7);
      float dust = smoothstep(0.30, 0.55, sealFbm(gp * 5.3 + 11.0));
      neb *= 0.55 + 0.45 * dust;
      float shade = clamp(lum / ${TEAL_LUM.toFixed(3)}, 0.35, 1.2);
      diffuseColor.rgb = mix(c, neb * shade, body);
      // stars: a dense field of small ones plus a few big bright ones; they twinkle as the view changes
      vec3 vd = normalize(vViewPosition);
      float stars = 0.0;
      vec3 starC = vec3(1.0);
      for (int L = 0; L < 2; L++) {
        float sc = L == 0 ? 22.0 : 9.0;
        vec3 sp = vSealObj * sc + float(L) * 17.3;
        vec3 cell = floor(sp);
        float h = sealHash(cell);
        vec3 jit = vec3(sealHash(cell + 7.1), sealHash(cell + 3.3), sealHash(cell + 9.7)) * 0.6 + 0.2;
        float d = length(fract(sp) - jit);
        float r = L == 0 ? 0.13 : 0.2;
        float on = step(L == 0 ? 0.62 : 0.86, h);
        float core = on * (1.0 - smoothstep(0.0, r, d));
        float halo = on * (1.0 - smoothstep(0.0, r * 2.4, d)) * 0.25;
        float tw = 0.45 + 0.55 * sin(h * 91.0 + dot(vd, vec3(17.0, 11.0, 23.0)) * (L == 0 ? 1.0 : 0.6));
        stars += (core + halo) * tw * (L == 0 ? 1.0 : 1.8);
        if (L == 1 && core > 0.0) starC = mix(vec3(1.0, 0.92, 1.0), vec3(0.75, 0.92, 1.0), fract(h * 13.0));
      }
      diffuseColor.rgb += starC * stars * 0.6 * body;
      sealGlow = (starC * stars * 3.2 + neb * 0.45) * body;
    } else {
      vec3 tinted = uSealTint.rgb * (lum / ${TEAL_LUM.toFixed(3)});
      diffuseColor.rgb = mix(c, tinted, body * uSealTint.a);
    }
  }
#endif
`;

/** Glossy toon skin per the style frame: the GLB's textures under a clearcoat, and LOOK's seal rim/bounce (shared base). */
export function makeSkin(src: Material, opts: { normal?: boolean } = {}): MeshPhysicalMaterial {
  const s = src as MeshStandardMaterial;
  const m = new MeshPhysicalMaterial({
    name: 'seal/skin',
    map: s.map as Texture | null,
    roughnessMap: s.roughnessMap,
    roughness: 0.8,
    metalness: 0,
    clearcoat: 0.8,
    clearcoatRoughness: 0.14,
    sheen: 0.25,
    sheenRoughness: 0.5,
    sheenColor: '#c8fff5',
    envMapIntensity: 0.9,
    // a touch of self-light from the colour map: racers are mostly seen from
    // behind against the low sun, and the art keeps their shadow side bright
    emissive: '#ffffff',
    emissiveMap: s.map as Texture | null,
    emissiveIntensity: 0.05,
  });
  // the posed models (seal-pose-*.glb) carry a normal map
  if (opts.normal && s.normalMap) { m.normalMap = s.normalMap; m.normalScale.copy(s.normalScale); }
  return lookPatch(m, 'sealSkin');
}

/**
 * One seal's own copy of the skin with its tint and boost face. Every copy has
 * the same program cache key, so all seals share one compiled program; only
 * the two uniforms differ (uploaded when the renderer switches material).
 */
export interface SealMaterialOpts {
  /** Eye placement for the boost face (default: the standing seal's, SEAL_FACE_U). */
  eye?: { value: Vector4 };
  eyeZ?: { value: number };
  /** Lid colour of the boost face (default: the standing seal's teal). */
  lid?: { value: Color };
  /** Flipper paddle: x = left angle, y = right angle (radians, + = up); pivot = left shoulder (metres). */
  flap?: Vector4;
  flapPivot?: Vector3;
  /**
   * Dithered cross-fade between the standing seal and a posed model: x = amount 0..1, y = 1 for the
   * outgoing model (drawn where the screen-door noise >= x), 0 for the incoming one (noise < x), so
   * the two are exactly complementary. Default (0, 1): always drawn.
   */
  fade?: Vector2;
}

const FADE_FRAG = /* glsl */ `
  if (uSealFade.x > 0.0 || uSealFade.y < 0.5) {
    float sealN = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    if ((uSealFade.y > 0.5) == (sealN < uSealFade.x)) discard;
  }
`;

/**
 * Flipper paddle (slide seal): vertices with a flipper weight (aSealFlip, sign =
 * side) turn about the body's long axis at that side's shoulder. Models
 * without the attribute read 0 and are untouched.
 */
const FLAP_VERT = /* glsl */ `
  if (aSealFlip != 0.0) {
    float side = sign(aSealFlip);
    vec2 pv = vec2(uSealFlapPivot.x * side, uSealFlapPivot.y);
    float ang = side * abs(aSealFlip) * (side > 0.0 ? uSealFlap.x : uSealFlap.y);
    vec2 d = transformed.xy - pv;
    float c = cos(ang), s = sin(ang);
    transformed.xy = pv + vec2(c * d.x - s * d.y, s * d.x + c * d.y);
  }
`;

export function sealMaterial(base: Material, tint: Vector4, face: Vector4, o: SealMaterialOpts = {}): Material {
  const m = base.clone();
  const prev = base.onBeforeCompile;
  const key = base.customProgramCacheKey();
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms, r: WebGLRenderer) => {
    prev.call(base, sh, r);
    sh.uniforms.uSealTint = { value: tint };
    sh.uniforms.uSealFace = { value: face };
    Object.assign(sh.uniforms, SEAL_FACE_U);
    if (o.eye) sh.uniforms.uSealEye = o.eye;
    if (o.eyeZ) sh.uniforms.uSealEyeZ = o.eyeZ;
    if (o.lid) sh.uniforms.uSealLid = o.lid;
    sh.uniforms.uSealFlap = { value: o.flap ?? new Vector4() };
    sh.uniforms.uSealFlapPivot = { value: o.flapPivot ?? new Vector3() };
    sh.uniforms.uSealFade = { value: o.fade ?? new Vector2(0, 1) };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 aSealRest;\nattribute float aSealFlip;\nvarying vec3 vSealRest;\nvarying vec3 vSealObj;\nuniform vec4 uSealFlap;\nuniform vec3 uSealFlapPivot;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>\nvSealRest = aSealRest;\nvSealObj = position;\n${FLAP_VERT}`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec4 uSealTint;\nuniform vec4 uSealFace;\nuniform vec4 uSealEye;\nuniform float uSealEyeZ;\nuniform vec3 uSealLid;\nuniform vec3 uSealBrow;\nuniform vec2 uSealFade;\nvarying vec3 vSealRest;\nvarying vec3 vSealObj;\n' + NOISE_GLSL)
      .replace('#include <map_fragment>', `${FADE_FRAG}\n#include <map_fragment>\n${TINT_FRAG}\n${FACE_FRAG}`)
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\ntotalEmissiveRadiance += sealGlow;')
      .replace('#include <lights_physical_fragment>', `#include <lights_physical_fragment>\n${WET_FRAG}`)
      .replace('#include <opaque_fragment>', `${EDGE_FRAG}\n#include <opaque_fragment>`);
  };
  m.customProgramCacheKey = () => `${key}+seal-tint3`;
  return m;
}

// ------------------------------------------------------------------ loading
interface LodSource { geometry: BufferGeometry; inverses: Matrix4[]; rest: Vector3[] }

/** Posed models (seal-pose-*): rigid, same space as seal.glb, swapped in by cross-fade. */
export type SealPose = 'wave' | 'victory' | 'clap';
export const SEAL_POSES: readonly SealPose[] = ['wave', 'victory', 'clap'];
export interface PosedModel { hero: BufferGeometry; lod: BufferGeometry | null; material: MeshPhysicalMaterial }

export interface SealAsset {
  /** posed models, filled in as they arrive (they load after the standing seal and never block it) */
  poses: Partial<Record<SealPose, PosedModel>>;
  hero: BufferGeometry;
  lod: BufferGeometry | null;
  material: MeshPhysicalMaterial;
  /** bone rest positions relative to the parent (metres), in BONE_NAMES order */
  rest: Vector3[];
  heroInverses: Matrix4[];
  lodInverses: Matrix4[] | null;
}

async function loadSkinned(loader: GLTFLoader, name: string): Promise<LodSource & { material: Material }> {
  const gltf = await loader.loadAsync(assetUrl(`models/${name}.glb`));
  let mesh: SkinnedMesh | null = null;
  gltf.scene.traverse((o) => { if (!mesh && (o as SkinnedMesh).isSkinnedMesh) mesh = o as SkinnedMesh; });
  if (!mesh) throw new Error(`${name}.glb has no skinned mesh (rebuild it with scripts/build-seal.mjs)`);
  const sm = mesh as SkinnedMesh;
  const bones = sm.skeleton.bones;
  if (bones.length !== BONE_NAMES.length) throw new Error(`${name}.glb: expected ${BONE_NAMES.length} joints, found ${bones.length}`);
  // rest-space position per vertex (the boost face is drawn in it): the root's inverse bind
  // matrix holds the GLB's dequantisation (the root bone sits at the origin)
  const g = sm.geometry;
  const p = g.getAttribute('position');
  const rest = new Float32Array(p.count * 3);
  const v = new Vector3();
  const q = sm.skeleton.boneInverses[0]!;
  for (let i = 0; i < p.count; i++) { v.fromBufferAttribute(p, i).applyMatrix4(q); v.toArray(rest, i * 3); }
  g.setAttribute('aSealRest', new Float32BufferAttribute(rest, 3));
  return {
    geometry: sm.geometry,
    inverses: sm.skeleton.boneInverses.map((m) => m.clone()),
    rest: bones.map((b) => b.position.clone()),
    material: Array.isArray(sm.material) ? sm.material[0]! : sm.material,
  };
}

/** A rigid seal GLB as float positions in model space (metres), with aSealRest = position. */
async function loadRigid(loader: GLTFLoader, name: string): Promise<{ geometry: BufferGeometry; material: Material }> {
  const gltf = await loader.loadAsync(assetUrl(`models/${name}.glb`));
  let mesh: Mesh | null = null;
  gltf.scene.traverse((o) => { if (!mesh && (o as Mesh).isMesh) mesh = o as Mesh; });
  if (!mesh) throw new Error(`${name}.glb has no mesh`);
  const m = mesh as Mesh;
  m.updateWorldMatrix(true, false);
  const p = m.geometry.getAttribute('position');
  const pos = new Float32Array(p.count * 3);
  const v = new Vector3();
  for (let i = 0; i < p.count; i++) { v.fromBufferAttribute(p, i).applyMatrix4(m.matrixWorld); v.toArray(pos, i * 3); }
  const g = m.geometry.clone();
  const pa = new Float32BufferAttribute(pos, 3);
  g.setAttribute('position', pa);
  g.setAttribute('aSealRest', pa);
  g.computeBoundingSphere();
  return { geometry: g, material: Array.isArray(m.material) ? m.material[0]! : m.material };
}

function loadPoses(loader: GLTFLoader, a: SealAsset): void {
  for (const pose of SEAL_POSES) {
    const name = `seal-pose-${pose}`;
    if (!availableGlbs.includes(name)) continue;
    void (async () => {
      try {
        // the pose seals with sockets are in the reference space: map them onto this seal
        const fit = fitOf(a.hero, 'stand');
        const hero = await loadRigid(loader, name);
        const lod = availableGlbs.includes(`${name}-lod1`) ? toGameSpace((await loadRigid(loader, `${name}-lod1`)).geometry, fit) : null;
        a.poses[pose] = { hero: toGameSpace(hero.geometry, fit), lod, material: makeSkin(hero.material, { normal: true }) };
      } catch (e) { console.warn(`${name}.glb failed to load; the skinned pose is used instead`, e); }
    })();
  }
}

let pending: Promise<SealAsset | null> | null = null;
let asset: SealAsset | null | undefined;

/** Loads seal.glb (+ seal-lod1.glb if present); null if there is no GLB or it fails (the code-built seal is used). */
export function loadSealAsset(): Promise<SealAsset | null> {
  pending ??= (async () => {
    if (!availableGlbs.includes('seal')) return null;
    try {
      const loader = gltfLoader();
      const hero = await loadSkinned(loader, 'seal');
      let lod: LodSource | null = null;
      if (availableGlbs.includes('seal-lod1')) {
        try { lod = await loadSkinned(loader, 'seal-lod1'); } catch (e) { console.warn('seal-lod1.glb failed to load; drawing the hero mesh at all distances', e); }
      }
      const a: SealAsset = {
        poses: {}, hero: hero.geometry, lod: lod?.geometry ?? null, material: makeSkin(hero.material),
        rest: hero.rest, heroInverses: hero.inverses, lodInverses: lod?.inverses ?? null,
      };
      loadPoses(loader, a);
      return a;
    } catch (e) {
      console.warn('seal.glb failed to load; using the code-built seal', e);
      return null;
    }
  })().then((a) => (asset = a));
  return pending;
}

// ------------------------------------------------------------------ CLOSE tier
/**
 * Higher-detail standing seal and poses for close-ups (the lobby and the podium only; at most a
 * few seals on screen): seal-close.glb (50k tris, skinned like seal.glb, 2048 colour + 1024
 * normal map) and seal-pose-*-close.glb (50k). Same space, skeleton and shader as the game tier,
 * so a seal switches to it with no visible jump. Loaded lazily (requestSealClose), never by the race.
 */
export interface SealCloseAsset {
  hero: BufferGeometry;
  inverses: Matrix4[];
  material: MeshPhysicalMaterial;
  poses: Partial<Record<SealPose, PosedModel>>;
}
let closePending: Promise<SealCloseAsset | null> | null = null;
let closeAsset: SealCloseAsset | null = null;

/** Start loading the close tier (after the game-tier seal); safe to call often. */
export function requestSealClose(): Promise<SealCloseAsset | null> {
  closePending ??= (async () => {
    const a = await loadSealAsset();
    if (!a || !availableGlbs.includes('seal-close')) return null;
    const loader = gltfLoader();
    const h = await loadSkinned(loader, 'seal-close');
    const c: SealCloseAsset = { hero: h.geometry, inverses: h.inverses, material: makeSkin(h.material, { normal: true }), poses: {} };
    closeAsset = c;
    for (const pose of SEAL_POSES) {
      const name = `seal-pose-${pose}-close`;
      if (!availableGlbs.includes(name)) continue;
      try {
        const r = await loadRigid(loader, name);
        c.poses[pose] = { hero: toGameSpace(r.geometry, fitOf(a.hero, 'stand')), lod: null, material: makeSkin(r.material, { normal: true }) };
      } catch (e) { console.warn(`${name}.glb failed to load; the game-tier pose is used`, e); }
    }
    return c;
  })().catch((e) => { console.warn('seal-close.glb failed to load; the game-tier seal is used', e); return null; });
  return closePending;
}

/** Suspense read: throws until loaded; then the asset or null (fallback). */
export function useSealAsset(): SealAsset | null {
  if (asset !== undefined) return asset;
  throw loadSealAsset();
}

// ------------------------------------------------------------------ instances
export interface SealInstance {
  group: Group;
  hero: SkinnedMesh;
  lod: SkinnedMesh | null;
  bones: Record<BoneName, Bone>;
  /** Body tint of this seal: rgb (linear) + amount; amount 0 = the model's own teal. */
  tint: Vector4;
  /** Recolour the teal body (face and belly keep their colours); null = the model's own teal. */
  setTint(color: ColorRepresentation | null, amount?: number): void;
  /** Boost face amount of this seal (0..1; x of the vector). */
  face: Vector4;
  setFace(amount: number): void;
  /**
   * Swap to a posed model (or back to the skinned standing seal with null) by a 0.15 s dithered
   * cross-fade. Returns false if that pose model is not loaded (yet): use the skinned pose then.
   * While a pose shows, keep the bones at rest ('sit') so anchors (cosmetics) stay on the head.
   */
  showPose(pose: SealPose | null): boolean;
  /** The pose being shown or faded in (null = the standing seal). */
  readonly pose: SealPose | null;
  /** Cross-fade position: 0 = the standing seal, 1 = the posed model. */
  readonly poseAmount: number;
  /** Cosmetics: the posed model's shape (group space), once loaded. */
  poseGeometry(p: SealPose): BufferGeometry | null;
  /**
   * Advance the cross-fade and set which meshes draw; call once per frame (`far` = the far
   * meshes). It sets the hero / lod / close / posed visibility itself.
   */
  updatePose(dt: number, far?: boolean): void;
  /**
   * Use the CLOSE tier (lobby, podium) once it is loaded; the first call starts loading it.
   * Takes effect in updatePose; the game tier is drawn until it arrives.
   */
  setClose(on: boolean): void;
  /**
   * Free what this seal owns on the GPU: its skeletons' bone textures and its own (cloned) materials.
   * The geometry and textures of the loaded seal files are shared and stay. Call once, when the seal
   * is gone for good (its scene unmounts).
   */
  dispose(): void;
}

const _c = new Color();
/** Cross-fade length (s) between the standing seal and a posed model. */
export const POSE_FADE = 0.15;

/** One seal: its own skeleton, the shared geometry + material for both LODs. */
export function createSeal(a: SealAsset): SealInstance {
  const bones = {} as Record<BoneName, Bone>;
  BONE_NAMES.forEach((n, i) => {
    const b = new Bone();
    b.name = n;
    b.position.copy(a.rest[i]!);
    b.userData.rest = b.position.clone();
    const par = PARENT[n];
    if (par) bones[par].add(b);
    bones[n] = b;
  });
  const list = BONE_NAMES.map((n) => bones[n]);
  const group = new Group();
  group.add(bones.root);
  const tint = new Vector4(0, 0, 0, 0);
  const face = new Vector4(0, 0, 0, 0);
  const fadeOut = new Vector2(0, 1);
  const material = sealMaterial(a.material, tint, face, { fade: fadeOut });
  const mk = (g: BufferGeometry, inverses: Matrix4[]) => {
    const m = new SkinnedMesh(g, material);
    m.bind(new Skeleton(list, inverses), new Matrix4());
    // a fixed local sphere that holds every pose (lying ~1.6 m long, standing 1.25 m tall, flippers
    // raised), so seals off screen are culled from the main, shadow and reflection passes; three
    // would otherwise re-skin every vertex on the CPU to compute it
    m.boundingSphere = new Sphere(new Vector3(0, 0.5, 0), 1.6);
    m.frustumCulled = true;
    group.add(m);
    return m;
  };
  const hero = mk(a.hero, a.heroInverses);
  // Seals.tsx turns shadows on for the player and the nearest few only
  hero.castShadow = false;
  const lod = a.lod && a.lodInverses ? mk(a.lod, a.lodInverses) : null;
  if (lod) lod.visible = false;

  // CLOSE tier standing mesh (same bones, its own inverse binds), created once it is loaded
  let closeOn = false;
  let closeMesh: SkinnedMesh | null = null;
  // posed models: created on first use; one shown (or fading) at a time; key = pose (+ '|c' close tier)
  const posed = new Map<string, { hero: Mesh; lod: Mesh | null; fade: Vector2 }>();
  let cur: SealPose | null = null; // target
  let shown: string | null = null; // the posed model on screen (incoming or outgoing)
  let amt = 0; // 0 = standing seal, 1 = posed model
  const keyOf = (p: SealPose) => (closeOn && closeAsset?.poses[p] ? `${p}|c` : p);
  const hidePosed = (k: string) => { const o = posed.get(k); if (o) { o.hero.visible = false; if (o.lod) o.lod.visible = false; } };
  const posedOf = (k: string) => {
    let r = posed.get(k);
    if (!r) {
      const [p, tier] = k.split('|') as [SealPose, string | undefined];
      const pm = (tier === 'c' ? closeAsset!.poses[p] : a.poses[p])!;
      const fade = new Vector2(0, 0);
      const mat = sealMaterial(pm.material, tint, face, { fade });
      const make = (g: BufferGeometry) => {
        const m = new Mesh(g, mat);
        m.frustumCulled = true;
        m.visible = false;
        group.add(m);
        return m;
      };
      r = { hero: make(pm.hero), lod: pm.lod ? make(pm.lod) : null, fade };
      posed.set(k, r);
    }
    return r;
  };
  return {
    group, hero, lod, bones, tint, face,
    get pose() { return cur; },
    get poseAmount() { return amt; },
    poseGeometry(p) { return a.poses[p]?.hero ?? null; },
    setClose(on) {
      closeOn = on;
      if (on) void requestSealClose();
    },
    showPose(p) {
      if (p && !a.poses[p]) return false;
      if (p === cur) return true;
      // switching straight from one pose to another: drop the old one at once, fade the new one in
      if (p && shown && shown.split('|')[0] !== p) { hidePosed(shown); amt = 0; }
      cur = p;
      if (p) { shown = keyOf(p); posedOf(shown); }
      return true;
    },
    updatePose(dt, far = false) {
      // the close tier arrived (or was switched): the standing mesh, and the pose model on screen
      if (closeOn && closeAsset && !closeMesh) {
        closeMesh = new SkinnedMesh(closeAsset.hero, sealMaterial(closeAsset.material, tint, face, { fade: fadeOut }));
        closeMesh.bind(new Skeleton(list, closeAsset.inverses), new Matrix4());
        closeMesh.boundingSphere = hero.boundingSphere!.clone();
        closeMesh.frustumCulled = true;
        group.add(closeMesh);
      }
      if (shown && cur && keyOf(cur) !== shown) { hidePosed(shown); shown = keyOf(cur); posedOf(shown); }
      const to = cur ? 1 : 0;
      if (to > amt) amt = Math.min(1, amt + dt / POSE_FADE);
      else if (to < amt) amt = Math.max(0, amt - dt / POSE_FADE);
      if (amt === 0 && !cur && shown) { hidePosed(shown); shown = null; }
      fadeOut.set(shown ? amt : 0, 1);
      if (shown) {
        const o = posed.get(shown)!;
        const pf = far && !!o.lod;
        o.hero.visible = amt > 0 && !pf;
        if (o.lod) o.lod.visible = amt > 0 && pf;
        o.hero.castShadow = hero.castShadow || (lod?.castShadow ?? false) || (closeMesh?.castShadow ?? false);
        o.fade.set(amt, 0);
      }
      // the standing seal (game or close tier) disappears once a pose is fully in
      const sf = far && !!lod;
      const near = amt < 1 && !sf;
      const useClose = closeOn && !!closeMesh;
      if (closeMesh) { closeMesh.visible = near && useClose; closeMesh.castShadow = hero.castShadow; }
      hero.visible = near && !useClose;
      if (lod) lod.visible = amt < 1 && sf;
    },
    setFace(amount) { face.x = amount < 0.002 ? 0 : Math.min(1, amount); },
    setTint(color, amount = 1) {
      if (color === null) { tint.set(0, 0, 0, 0); return; }
      _c.set(color);
      tint.set(_c.r, _c.g, _c.b, typeof color === 'string' && color.toLowerCase() === GALAXY_HEX ? 2 : amount);
    },
    dispose() {
      for (const m of [hero, lod, closeMesh]) {
        if (!m) continue;
        m.skeleton.dispose();
        if (m !== hero && m.material !== material) (m.material as Material).dispose();
      }
      material.dispose();
      for (const o of posed.values()) (o.hero.material as Material).dispose();
      posed.clear();
    },
  };
}
