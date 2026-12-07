/**
 * Shared material library (the "look"). One cached instance per material,
 * exported by name, so the whole scene compiles a handful of programs and the
 * quality setting can retune everything in one place.
 *
 * Shader extras are injected with onBeforeCompile into three's standard /
 * physical programs (lights, shadows, fog and the environment map keep working):
 *  - ice: transmission + IOR on High, fresnel rim, inner subsurface-style glow
 *  - cracks: emissive teal with a slow travelling pulse (one shared time uniform)
 *  - snow: soft, blue-violet in shadow, tiny view-dependent sparkle glints
 *  - stone / wood: low-frequency world-space variation so large faces never look flat
 *  - seal skin: clearcoat gloss; darker vertex colours (eyes, nose) get glossier
 *  - water: deep teal with moving caustic light
 *
 * Usage:  import { MAT, variant } from './look/materials';
 *         new Mesh(geo, MAT.ice)                              // shared instance
 *         variant(MAT.snow, { vertexColors: true, map: tex }) // cached variant, same shader extras
 */
import {
  AdditiveBlending, CanvasTexture, Color, DoubleSide, FrontSide, MeshBasicMaterial, MeshPhysicalMaterial, MeshStandardMaterial,
  SRGBColorSpace, ShaderMaterial, SpriteMaterial,
} from 'three';
import type { IUniform, Material, Texture } from 'three';
import { LOOK_TIME, applyPatch, patches } from './surfaces/core';
import { makeCanyonIce, makeGlacierIce, makeRiverIce, makeTerrain, setSurfaceQuality } from './surfaces';
import type { SurfaceQuality } from './surfaces';

export { LOOK_TIME };
export { setSurfaceQuality, surfaceQuality } from './surfaces';
export type { SurfaceQuality } from './surfaces';

// ------------------------------------------------------------------ palette
/** Brand and art palette, sampled from the title painting. */
export const PALETTE = {
  teal: new Color('#70c7ba'),
  tealGlow: new Color('#4ff3df'),
  tealDeep: new Color('#1b7f8f'),
  gold: new Color('#ffc56b'),
  goldDeep: new Color('#e9a93a'),
  iceTint: new Color('#bfe6f4'),
  iceDeep: new Color('#3aa6cf'),
  snow: new Color('#f6f8fc'),
  snowShadow: new Color('#a9b9e6'),
  navy: new Color('#0b1f2e'),
} as const;

// ------------------------------------------------------------------ shared uniforms
/** Global multiplier for crack / glow pulses (0 = steady). */
export const LOOK_PULSE: IUniform<number> = { value: 1 };
/** Strength of the snow sparkle glints (quality and preset tune it). */
export const LOOK_SPARKLE: IUniform<number> = { value: 1 };
/** Colour snow drifts toward in shadow (lighting presets set it). */
export const LOOK_SNOW_SHADOW: IUniform<Color> = { value: PALETTE.snowShadow.clone() };

/** Advance the shared clock. Lighting.tsx calls this once per frame; nobody else needs to. */
export function tickLook(dt: number): void {
  LOOK_TIME.value = (LOOK_TIME.value + Math.min(dt, 0.1)) % 10000;
}

// ------------------------------------------------------------------ shader patching
// applyPatch / the shared noise GLSL live in surfaces/core.ts (shared with the textured surfaces).

// ------------------------------------------------------------------ ice
const ICE_U = {
  uIceRim: { value: new Color('#dff9ff') },
  uIceGlow: { value: new Color('#2fd0e0') },
  uIceGlowAmt: { value: 0.32 },
  uIceRimAmt: { value: 0.9 },
};

const ICE_FRAG = /* glsl */ `
{
  vec3 V = normalize(vViewPosition);
  float ndv = saturate(dot(normal, V));
  float fres = pow(1.0 - ndv, 3.0);
  // inner glow: cloudy depth that is brightest looking straight in (subsurface feel)
  float n = lkFbm(vLookWorld * 0.28 + vec3(0.0, uLookTime * 0.015, 0.0));
  float veins = smoothstep(0.62, 0.9, lkFbm(vLookWorld * vec3(0.12, 0.5, 0.12)));
  vec3 inner = uIceGlow * (0.25 + 0.75 * n + veins * 0.6) * pow(ndv, 0.7) * uIceGlowAmt;
  outgoingLight += inner + uIceRim * fres * uIceRimAmt;
}`;

/**
 * Real refraction for the library's ice and the teal fish on High. Off: they are small props, and any
 * transmissive object in view makes three.js redraw the whole opaque scene into a full-size 4x MSAA
 * half-float target every frame (24-40 % of a High frame), so they keep Medium's look (translucent,
 * stronger inner glow) on every tier. They are created that way, so nothing made before the first
 * quality call starts with the pass. Only the obstacle ice block and the tunnel portals still refract
 * (props/iceLook.ts `keepTransmission`).
 */
const ICE_TRANSMISSION_ON_HIGH = false;

function makeIce(): MeshPhysicalMaterial {
  const m = new MeshPhysicalMaterial({
    name: 'look/ice',
    color: PALETTE.iceTint,
    roughness: 0.12,
    metalness: 0,
    transmission: 0,
    transparent: true,
    opacity: 0.88,
    thickness: 1.4,
    ior: 1.31,
    attenuationColor: new Color('#58b9d8'),
    attenuationDistance: 3.2,
    specularIntensity: 1,
    clearcoat: 0.6,
    clearcoatRoughness: 0.08,
    envMapIntensity: 1.2,
    side: FrontSide,
  });
  applyPatch(m, { key: 'ice', uniforms: ICE_U, fragFinal: ICE_FRAG });
  return m;
}

function makeIceCheap(): MeshStandardMaterial {
  const m = new MeshStandardMaterial({
    name: 'look/ice-cheap',
    color: new Color('#a8dcef'),
    roughness: 0.1,
    metalness: 0.05,
    transparent: true,
    opacity: 0.9,
    envMapIntensity: 1.3,
  });
  applyPatch(m, { key: 'ice-cheap', uniforms: ICE_U, fragFinal: ICE_FRAG });
  return m;
}

/** Thick, mostly opaque glacier ice for walls, tunnel shells and cliffs (no transmission: too big on screen). See surfaces/walls.ts. */
function makeGlacier(): MeshStandardMaterial {
  return makeGlacierIce();
}

// ------------------------------------------------------------------ cracks / glows
const CRACK_U = { uCrackLo: { value: 0.65 }, uCrackHi: { value: 1.35 } };
function makeCracks(): MeshStandardMaterial {
  const m = new MeshStandardMaterial({
    name: 'look/cracks',
    color: new Color('#9ff8ee'),
    emissive: PALETTE.tealGlow,
    emissiveIntensity: 2.4,
    roughness: 0.3,
    toneMapped: true,
  });
  applyPatch(m, {
    key: 'cracks',
    uniforms: { ...CRACK_U, uPulseAmt: LOOK_PULSE },
    fragEmissive: /* glsl */ `
    {
      // slow pulse that travels through the ice (phase from world position)
      float ph = dot(vLookWorld, vec3(0.11, 0.05, 0.13));
      float pulse = 0.5 + 0.5 * sin(uLookTime * 1.6 - ph * 2.0);
      pulse = mix(1.0, mix(uCrackLo, uCrackHi, pulse * pulse), uPulseAmt);
      totalEmissiveRadiance *= pulse;
    }`,
  });
  return m;
}

/** Unlit teal glow (rims, bulbs, logo halos). Bright enough to bloom. */
function makeGlow(color: Color, intensity: number, name: string): MeshBasicMaterial {
  const c = color.clone().multiplyScalar(intensity);
  return new MeshBasicMaterial({ name, color: c, toneMapped: false });
}

// ------------------------------------------------------------------ snow, rock, river ice, canyon ice
// Textured world-space surfaces from the texture sets: see surfaces/index.ts.
function makeSnow(): MeshStandardMaterial {
  return makeTerrain({
    name: 'look/snow', color: PALETTE.snow, roughness: 0.88, envMapIntensity: 0.55,
    rockAmt: 0, rockLo: 0, rockHi: 0, snowShadow: LOOK_SNOW_SHADOW, sparkle: LOOK_SPARKLE,
  });
}
function makeSnowGround(): MeshStandardMaterial {
  return makeTerrain({
    name: 'look/snow-ground', color: PALETTE.snow, roughness: 0.88, envMapIntensity: 0.55,
    rockAmt: 1, rockLo: 0.4, rockHi: 0.56, snowShadow: LOOK_SNOW_SHADOW, sparkle: LOOK_SPARKLE,
  });
}
function makeRockCliff(): MeshStandardMaterial {
  return makeTerrain({
    name: 'look/rock-cliff', color: PALETTE.snow, roughness: 0.9, envMapIntensity: 0.6,
    rockAmt: 1, rockLo: 0.7, rockHi: 0.84, snowShadow: LOOK_SNOW_SHADOW, sparkle: LOOK_SPARKLE,
  });
}

// ------------------------------------------------------------------ gold / stone / wood
function makeGold(): MeshStandardMaterial {
  const m = new MeshStandardMaterial({ name: 'look/gold', color: new Color('#f7c76a'), metalness: 1, roughness: 0.26, envMapIntensity: 1.6 });
  applyPatch(m, {
    key: 'gold',
    fragFinal: /* glsl */ `
    {
      // warm lift so gold reads gold even against a cool environment
      vec3 V = normalize(vViewPosition);
      float ndv = saturate(dot(normal, V));
      outgoingLight += vec3(0.38, 0.22, 0.05) * (0.25 + 0.5 * pow(1.0 - ndv, 2.0));
    }`,
  });
  return m;
}

function makeStone(): MeshStandardMaterial {
  const m = new MeshStandardMaterial({ name: 'look/stone', color: new Color('#dfe3ea'), roughness: 0.72, metalness: 0.02, envMapIntensity: 0.7 });
  applyPatch(m, {
    key: 'stone',
    fragRoughness: 'roughnessFactor = clamp(roughnessFactor + (lkNoise(vLookWorld * 3.0) - 0.5) * 0.2, 0.3, 1.0);',
    fragFinal: /* glsl */ `
    {
      float n = lkFbm(vLookWorld * 1.6);
      float speck = lkNoise(vLookWorld * 14.0);
      outgoingLight *= 0.88 + 0.18 * n + (speck - 0.5) * 0.05;
      outgoingLight *= mix(vec3(0.93, 0.95, 1.02), vec3(1.0), n);
    }`,
  });
  return m;
}

function makeWood(): MeshStandardMaterial {
  const m = new MeshStandardMaterial({ name: 'look/wood', color: new Color('#9a6a44'), roughness: 0.68, metalness: 0 });
  applyPatch(m, {
    key: 'wood',
    fragFinal: /* glsl */ `
    {
      // grain along local-ish Y/Z in world space; rings via stretched noise
      float g = lkNoise(vLookWorld * vec3(1.2, 1.2, 14.0) + lkNoise(vLookWorld * 3.0) * 1.5);
      float rings = sin((vLookWorld.x + vLookWorld.y) * 18.0 + g * 6.0) * 0.5 + 0.5;
      outgoingLight *= 0.78 + 0.22 * g + 0.08 * rings;
    }`,
  });
  return m;
}

// ------------------------------------------------------------------ seal
const SEAL_FRAG_ROUGH = /* glsl */ `
#ifdef USE_COLOR
  {
    // eyes and nose (dark vertex colours) are glassy; skin stays satin
    float v = dot(vColor.rgb, vec3(0.299, 0.587, 0.114));
    roughnessFactor = mix(0.06, roughnessFactor, smoothstep(0.03, 0.18, v));
  }
#endif
`;
const SEAL_FRAG = /* glsl */ `
{
  vec3 V = normalize(vViewPosition);
  float ndv = saturate(dot(normal, V));
  // soft warm rim from the low sun + a little teal bounce in the shadows
  outgoingLight += uSealRim * pow(1.0 - ndv, 4.0) * 0.18;
  float lum = dot(outgoingLight, vec3(0.299, 0.587, 0.114));
  outgoingLight += uSealBounce * (1.0 - smoothstep(0.05, 0.5, lum)) * 0.05;
}`;
const SEAL_U = { uSealRim: { value: new Color('#fff1d6') }, uSealBounce: { value: new Color('#5fe0d0') } };

function makeSealSkin(): MeshPhysicalMaterial {
  const m = new MeshPhysicalMaterial({
    name: 'look/seal-skin',
    color: new Color('#ffffff'),
    vertexColors: true,
    roughness: 0.36,
    clearcoat: 0.85,
    clearcoatRoughness: 0.16,
    sheen: 0.35,
    sheenRoughness: 0.5,
    sheenColor: new Color('#c8fff5'),
    envMapIntensity: 0.9,
  });
  applyPatch(m, { key: 'seal-skin', uniforms: SEAL_U, fragRoughness: SEAL_FRAG_ROUGH, fragFinal: SEAL_FRAG });
  return m;
}

function makeSealSolid(color: string, name: string): MeshPhysicalMaterial {
  const m = new MeshPhysicalMaterial({
    name, color: new Color(color), roughness: 0.36, clearcoat: 0.85, clearcoatRoughness: 0.16,
    sheen: 0.35, sheenRoughness: 0.5, sheenColor: new Color('#c8fff5'), envMapIntensity: 0.9,
  });
  applyPatch(m, { key: name, uniforms: SEAL_U, fragFinal: SEAL_FRAG });
  return m;
}

function makeSealEye(): MeshPhysicalMaterial {
  return new MeshPhysicalMaterial({
    name: 'look/seal-eye', color: new Color('#1d3442'), roughness: 0.05, clearcoat: 1, clearcoatRoughness: 0.02,
    ior: 1.5, specularIntensity: 1, envMapIntensity: 1.6,
  });
}

// ------------------------------------------------------------------ water
function makeWaterOpen(): MeshPhysicalMaterial {
  const m = new MeshPhysicalMaterial({
    name: 'look/water-open',
    color: new Color('#2fd3d6'),
    roughness: 0.06,
    metalness: 0,
    transparent: true,
    opacity: 0.86,
    clearcoat: 1,
    clearcoatRoughness: 0.05,
    envMapIntensity: 1.4,
  });
  applyPatch(m, {
    key: 'water-open',
    uniforms: { uWaterDeep: { value: new Color('#06889c') }, uWaterGlow: { value: new Color('#5ff7e6') } },
    fragFinal: /* glsl */ `
    {
      vec3 V = normalize(vViewPosition);
      float ndv = saturate(dot(normal, V));
      vec3 p = vLookWorld * 0.35;
      float t = uLookTime * 0.35;
      // two drifting noise layers folded into caustic ridges
      float c1 = lkNoise(p + vec3(t, 0.0, t * 0.6));
      float c2 = lkNoise(p * 1.7 - vec3(t * 0.7, 0.0, -t * 0.4));
      float caustic = pow(max(1.0 - abs(c1 - c2) * 2.0, 0.0), 6.0);
      outgoingLight = mix(outgoingLight, uWaterDeep, 0.5 * ndv);
      outgoingLight += uWaterGlow * caustic * 0.35;
      outgoingLight += vec3(0.85, 0.95, 1.0) * pow(1.0 - ndv, 5.0) * 0.6;
    }`,
  });
  return m;
}

// ------------------------------------------------------------------ light shafts
/**
 * Soft volumetric light-shaft card (tunnel, canyon). Use on a cone or a quad
 * whose UV v runs 0 (source) .. 1 (far end). Additive, no depth write, fog-free.
 */
function makeLightShaft(color: string, name: string, strength = 0.32): ShaderMaterial {
  return new ShaderMaterial({
    name,
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    side: DoubleSide,
    fog: false,
    uniforms: { uTime: LOOK_TIME, uColor: { value: new Color(color) }, uStrength: { value: strength } },
    vertexShader: /* glsl */ `
      varying vec2 vUv; varying float vFacing; varying vec3 vWorld;
      void main() {
        vUv = uv;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        #ifdef USE_INSTANCING
          wp = modelMatrix * instanceMatrix * vec4(position, 1.0);
        #endif
        vWorld = wp.xyz;
        vec3 n = normalize(mat3(modelMatrix) * normal);
        vFacing = abs(dot(n, normalize(cameraPosition - wp.xyz)));
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime; uniform vec3 uColor; uniform float uStrength;
      varying vec2 vUv; varying float vFacing; varying vec3 vWorld;
      void main() {
        float along = smoothstep(0.0, 0.12, vUv.y) * (1.0 - smoothstep(0.35, 1.0, vUv.y));
        float across = max(sin(vUv.x * 3.14159), 0.0);
        across = pow(across, 1.6);
        // drifting dust streaks
        float streak = 0.65 + 0.35 * sin(vUv.x * 23.0 + uTime * 0.4 + sin(vUv.x * 7.0)) ;
        float a = along * across * streak * vFacing * uStrength;
        gl_FragColor = vec4(uColor * a, a);
      }`,
  });
}


// ------------------------------------------------------------------ fish (Golden_Fish GLB)
function makeFishGold(): MeshStandardMaterial {
  const m = new MeshStandardMaterial({
    name: 'look/fish-gold', color: new Color('#ffc56b'), metalness: 1, roughness: 0.2, envMapIntensity: 1.8,
    emissive: new Color('#ffa830'), emissiveIntensity: 0.55,
  });
  applyPatch(m, {
    key: 'fish-gold',
    uniforms: { uPulseAmt: LOOK_PULSE },
    fragEmissive: /* glsl */ `
    {
      // soft breathing glow, offset per fish by position
      float ph = dot(vLookWorld, vec3(0.7, 0.3, 0.5));
      totalEmissiveRadiance *= mix(1.0, 0.8 + 0.4 * (0.5 + 0.5 * sin(uLookTime * 2.4 + ph)), uPulseAmt);
    }`,
    fragFinal: /* glsl */ `
    {
      vec3 V = normalize(vViewPosition);
      float ndv = saturate(dot(normal, V));
      // warm rim that crosses the bloom threshold: the fish reads as glowing gold at a distance
      outgoingLight += vec3(1.0, 0.72, 0.28) * pow(1.0 - ndv, 2.5) * 1.4;
    }`,
  });
  return m;
}

function makeFishTeal(): MeshPhysicalMaterial {
  const m = new MeshPhysicalMaterial({
    name: 'look/fish-teal', color: new Color('#70c7ba'), roughness: 0.06, metalness: 0,
    transmission: 0, transparent: true, opacity: 0.85, thickness: 0.6, ior: 1.45, attenuationColor: new Color('#2fd8c4'), attenuationDistance: 0.8,
    clearcoat: 1, clearcoatRoughness: 0.03, envMapIntensity: 1.6,
    emissive: new Color('#1fbfae'), emissiveIntensity: 0.35,
  });
  applyPatch(m, {
    key: 'fish-teal',
    uniforms: { uFishRim: { value: new Color('#ffc56b') }, uFishCore: { value: new Color('#4ff3df') } },
    fragFinal: /* glsl */ `
    {
      vec3 V = normalize(vViewPosition);
      float ndv = saturate(dot(normal, V));
      float fres = pow(1.0 - ndv, 3.0);
      // crystal facets: inner sparkle + teal core glow, gold rim (blooms)
      float facets = lkNoise(vLookWorld * 9.0 + vec3(0.0, uLookTime * 0.6, 0.0));
      outgoingLight += uFishCore * (0.35 + 0.5 * smoothstep(0.6, 0.95, facets)) * pow(ndv, 1.5) * 0.6;
      outgoingLight += uFishRim * fres * 2.2;
    }`,
  });
  return m;
}

let haloTex: CanvasTexture | null = null;
function fishHaloTexture(): CanvasTexture {
  if (haloTex) return haloTex;
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const grd = g.createRadialGradient(64, 64, 0, 64, 64, 64);
  grd.addColorStop(0, 'rgba(255,255,255,0.9)');
  grd.addColorStop(0.25, 'rgba(255,255,255,0.45)');
  grd.addColorStop(0.6, 'rgba(255,255,255,0.12)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  haloTex = new CanvasTexture(c);
  haloTex.colorSpace = SRGBColorSpace;
  return haloTex;
}
function makeHalo(color: string, intensity: number, name: string): SpriteMaterial {
  return new SpriteMaterial({
    name, map: fishHaloTexture(), color: new Color(color).multiplyScalar(intensity), transparent: true,
    depthWrite: false, blending: AdditiveBlending, toneMapped: false, fog: true,
  });
}

// ------------------------------------------------------------------ the library
/**
 * One factory per library material. Each is built on its first use (not the
 * whole library at once), so a page only creates, compiles and downloads
 * textures for what it shows: the lobby no longer asks for the canyon or
 * river ice surface textures.
 */
const FACTORIES = {
  /** Translucent ice (no transmission on any tier: see ICE_TRANSMISSION_ON_HIGH). Props: blocks, crystals, icicles, benches. */
  ice: () => makeIce(),
  /** Ice without transmission, always cheap (use for many small instanced pieces). */
  iceCheap: () => makeIceCheap(),
  /** Thick glacier ice for walls, cliffs and tunnel shells: strata, depth glow, rim. Opaque. */
  glacier: () => makeGlacier(),
  /** Glowing teal cracks / trims: emissive with a slow travelling pulse. Blooms. */
  cracks: () => makeCracks(),
  /** Unlit teal glow (rims, bulbs, logo halos), bright enough to bloom. */
  glowTeal: () => makeGlow(PALETTE.tealGlow, 2.2, 'look/glow-teal'),
  /**
   * The same glow for plain meshes that share a scene with instanced `glowTeal` users (chunk props, the tow
   * rope): one material on both kinds makes three re-derive its program at every switch, every frame.
   */
  glowTealPlain: () => makeGlow(PALETTE.tealGlow, 2.2, 'look/glow-teal-plain'),
  /** Unlit gold glow (fish halo, trophy, burst props). */
  glowGold: () => makeGlow(PALETTE.gold, 2.0, 'look/glow-gold'),
  /**
   * Snow (Snow_Ground): world-space, two rotated layers + big soft brightness drifts, side
   * projections on steep faces, sun glints that follow the camera, blue-violet in shadow. Props, caps, drifts.
   */
  snow: () => makeSnow(),
  /** Terrain: MAT.snow plus Snowy_Rock_Cliff (triplanar) on faces steeper than ~60°. Road, valley floor, cliffs. */
  snowGround: () => makeSnowGround(),
  /** Snowy_Rock_Cliff, triplanar, with snow only on flat tops. Valley walls, rock faces, cliffs. */
  rockCliff: () => makeRockCliff(),
  /** Polished metallic gold trim (arch trims, cannons, trophies). */
  gold: () => makeGold(),
  /** Carved pale stone (arch blocks, pillars, plinths). */
  stone: () => makeStone(),
  /** Warm wood (log obstacle, crates, bunting poles). */
  wood: () => makeWood(),
  /** Glossy seal skin, vertex coloured (teal body, cream belly, dark eyes/nose get glassy). */
  sealSkin: () => makeSealSkin(),
  /** Glossy seal skin, solid teal (for split meshes). */
  sealTeal: () => makeSealSolid('#55cfbf', 'look/seal-teal'),
  /** Glossy seal belly / muzzle, solid cream. */
  sealCream: () => makeSealSolid('#f4e8cf', 'look/seal-cream'),
  /** Dark-teal glassy eye / nose with a sharp highlight. */
  sealEye: () => makeSealEye(),
  /**
   * Frozen river / lake ice (Frozen_River_Ice): opaque, glossy, a slowly drifting deep layer
   * under it (caustics, fish shadows, bubbles), planar reflections on High. World space (any flat mesh).
   */
  riverIce: () => makeRiverIce(),
  /** Same instance as `riverIce` (Track.tsx's river uses this name). */
  water: (): MeshStandardMaterial => MAT.riverIce,
  /** Open liquid water with moving caustics (transparent). */
  waterOpen: () => makeWaterOpen(),
  /** Ice Canyon walls, pillars, tunnels (Canyon_IceWall): triplanar, translucent depth, fresnel rim, pulsing teal cracks. */
  canyonIce: () => makeCanyonIce(),
  /** Warm light shaft card (Glacier sun, tunnel exit). */
  shaftWarm: () => makeLightShaft('#ffe3b0', 'look/shaft-warm', 0.14),
  /** Cold teal light shaft card (tunnel, Ice Canyon). */
  shaftCold: () => makeLightShaft('#8eeaff', 'look/shaft-cold'),
  /** Gold fish: polished metallic gold #FFC56B, breathing emissive glow + warm rim that blooms. */
  fishGold: () => makeFishGold(),
  /** Rare teal fish: translucent teal #70C7BA crystal (no transmission: ICE_TRANSMISSION_ON_HIGH), gold fresnel rim, inner glow. */
  fishTeal: () => makeFishTeal(),
  /** Soft additive halo for a Sprite behind the rare teal fish (scale it ~1.6x the fish). */
  fishHaloTeal: () => makeHalo('#4ff3df', 1.4, 'look/fish-halo-teal'),
  /** Same halo in gold (optional, for gold fish). */
  fishHaloGold: () => makeHalo('#ffc56b', 1.1, 'look/fish-halo-gold'),
};

type Factories = typeof FACTORIES;
type Library = { [K in keyof Factories]: ReturnType<Factories[K]> };
export type LookMaterialName = keyof Library;
const lib: Partial<Library> = {};

/** The shared materials, each created on first access. */
export const MAT: Library = new Proxy({} as Library, {
  get(_t, key: string) {
    const k = key as LookMaterialName;
    if (!(k in FACTORIES)) return undefined;
    return (lib[k] ??= FACTORIES[k]() as never);
  },
});

/** Same as `MAT[name]`. */
export function getMaterial(name: LookMaterialName): Material {
  return MAT[name];
}

// ------------------------------------------------------------------ variants
export interface VariantOptions {
  vertexColors?: boolean;
  map?: Texture | null;
  color?: string;
  side?: 'front' | 'double';
  opacity?: number;
  /** The race road's mesh (uv = lateral / 4, s / 4): turns on the road details (SF_ROAD, terrain only). */
  road?: boolean;
}
const variants = new Map<string, Material>();
const texIds = new WeakMap<Texture, number>();
let texCounter = 0;

/**
 * A cached copy of a library material with its shader extras kept, e.g.
 * `variant(MAT.snow, { vertexColors: true, map: snowTex })` for the road.
 * The same options always return the same instance.
 */
export function variant<T extends Material>(base: T, opts: VariantOptions): T {
  let texKey = 'none';
  if (opts.map) {
    if (!texIds.has(opts.map)) texIds.set(opts.map, ++texCounter);
    texKey = String(texIds.get(opts.map));
  }
  const key = `${base.uuid}|${opts.vertexColors ? 1 : 0}|${texKey}|${opts.color ?? ''}|${opts.side ?? ''}|${opts.opacity ?? ''}|${opts.road ? 1 : 0}`;
  const hit = variants.get(key);
  if (hit) return hit as T;
  const m = base.clone() as T;
  const p = patches.get(base);
  if (p) applyPatch(m, p);
  if (opts.vertexColors !== undefined) m.vertexColors = opts.vertexColors;
  const mm = m as unknown as { map?: Texture | null; color?: Color };
  if (opts.map !== undefined) mm.map = opts.map;
  if (opts.color && mm.color) mm.color.set(opts.color);
  if (opts.side) m.side = opts.side === 'double' ? DoubleSide : FrontSide;
  if (opts.opacity !== undefined) { m.opacity = opts.opacity; m.transparent = opts.opacity < 1; }
  if (opts.road) {
    const mm2 = m as unknown as { defines?: Record<string, string> };
    mm2.defines = { ...(mm2.defines ?? {}), SF_ROAD: '' };
  }
  m.name = `${base.name}+v`;
  variants.set(key, m);
  return m;
}

/**
 * Adds a library material's shader extras to someone else's material (keeps
 * its colours, maps and settings). Use when a mesh already has a tuned
 * material, e.g. `lookPatch(myIceMat, 'ice')`.
 */
export function lookPatch<T extends Material>(m: T, kind: 'ice' | 'glacier' | 'cracks' | 'snow' | 'gold' | 'stone' | 'wood' | 'sealSkin' | 'waterOpen' | 'canyonIce' | 'rockCliff'): T {
  const p = patches.get(MAT[kind]);
  if (p) { applyPatch(m, { ...p, key: `${p.key}-ext-${m.type}` }); m.needsUpdate = true; }
  return m;
}

// ------------------------------------------------------------------ quality
/** Ice transmission on/off etc. Called by quality.ts; others don't need it. */
export function applyMaterialQuality(high: boolean, surfaces?: SurfaceQuality, reflections?: boolean, transmission = high): void {
  const real = transmission && ICE_TRANSMISSION_ON_HIGH;
  const ice = MAT.ice;
  ice.transmission = real ? 0.55 : 0;
  ice.transparent = !real;
  ice.opacity = real ? 1 : 0.88;
  ice.needsUpdate = true;
  for (const m of variants.values()) {
    if (m.name.startsWith('look/ice+')) {
      const pm = m as MeshPhysicalMaterial;
      pm.transmission = ice.transmission; pm.transparent = ice.transparent; pm.opacity = ice.opacity; pm.needsUpdate = true;
    }
  }
  const ft = MAT.fishTeal;
  ft.transmission = real ? 0.7 : 0;
  ft.transparent = !real;
  ft.opacity = real ? 1 : 0.85;
  ft.needsUpdate = true;
  ICE_U.uIceGlowAmt.value = real ? 0.32 : 0.42;
  LOOK_SPARKLE.value = high ? 1 : 0.8;
  // textured surfaces: second layers, inner ice and planar reflections on High only
  setSurfaceQuality(surfaces ?? (high ? 'high' : 'medium'), reflections ?? high);
}
