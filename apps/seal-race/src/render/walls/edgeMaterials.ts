/**
 * Materials for the track-edge kit (EdgeKit.tsx): the segment
 * textures, bent along the track spline in the vertex shader, with the look
 * library's shading on top.
 *
 * Bend: every instance carries (s centre, length along s, outward distance
 * from the road edge, height) and (height scale, depth scale, side, skew).
 * The vertex shader maps the model's x to arc length, z to the outward
 * direction and y to the track's up, reading the track frames from a float
 * texture (`EDGE_FRAMES`: p + road half width, r, u every `ds` metres). So a
 * segment follows any curve without gaps and its outer row keeps to the road
 * edge even where the road widens. The model and the matrices stay in world
 * space (identity model matrix), so the look patches' world position and
 * normal are right.
 *
 * Looks (masks from the texture colours, since the textures are baked):
 *  - ice: glossy, a deep teal core seen straight on (fake depth, no
 *    transmission), a fresnel rim, and the painted teal cracks glowing with a
 *    slow travelling pulse; snow texels get the snow treatment;
 *  - rock: the painted rock as it is, with big gentle warm/cool masses;
 *    snow on the ledges;
 *  - snow (curbs): soft, blue-violet in shade, with sun glints that move with
 *    the camera.
 */
import { Color, DataTexture, FloatType, MeshDepthMaterial, NearestFilter, RGBADepthPacking, RGBAFormat, Vector3 } from 'three';
import type { IUniform, MeshStandardMaterial, Texture, WebGLProgramParametersWithUniforms, WebGLRenderer } from 'three';
import { applyPatch } from '../look/surfaces/core';
import { LOOK_SNOW_SHADOW, LOOK_SPARKLE } from '../look/materials';

/** Shared frame texture of the mounted track (one EdgeKit at a time). */
export const EDGE_FRAMES: IUniform<Texture | null> = { value: null };
/** (s of the first sample, metres per sample, sample count). */
export const EDGE_S: IUniform<Vector3> = { value: new Vector3(0, 0.5, 2) };

export function frameTexture(data: Float32Array<ArrayBuffer>, n: number): DataTexture {
  const t = new DataTexture(data, n, 3, RGBAFormat, FloatType);
  t.magFilter = t.minFilter = NearestFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

const BEND_HEAD = /* glsl */ `
uniform sampler2D uEdgeFrames;
uniform vec3 uEdgeS;
uniform float uEdgeFront;
attribute vec4 edgeA;
attribute vec4 edgeB;
vec4 edgeFetch(int row, float s) {
  float x = clamp((s - uEdgeS.x) / uEdgeS.y, 0.0, uEdgeS.z - 1.001);
  int i = int(floor(x));
  return mix(texelFetch(uEdgeFrames, ivec2(i, row), 0), texelFetch(uEdgeFrames, ivec2(i + 1, row), 0), x - float(i));
}
`;

/** Defines objectNormal (world) and, with `pos`, transformed (world). */
const bendCode = (pos: boolean) => /* glsl */ `
  // model +x along the track, +y up, front face (-z * uEdgeFront) toward the road;
  // the mapping flips x where needed so it never mirrors (no inside-out triangles)
  float eSide = edgeB.z;
  float eFlip = eSide * uEdgeFront;
  float eS = edgeA.x + position.x * edgeA.y * eFlip;
  vec4 eP = edgeFetch(0, eS);
  vec3 eR = normalize(edgeFetch(1, eS).xyz);
  vec3 eU = normalize(edgeFetch(2, eS).xyz);
  vec3 eT = normalize(cross(eU, eR));
  vec3 eOut = eR * eSide;
  vec3 eNl = normalize(normal / vec3(edgeA.y, edgeB.x, edgeB.y));
  vec3 objectNormal = eT * eNl.x * eFlip + eU * eNl.y + eOut * eNl.z * uEdgeFront;
  ${pos ? `
  float eD = edgeA.z + position.z * edgeB.y * uEdgeFront + edgeB.w * position.x;
  vec3 transformed = eP.xyz + eR * (eSide * (eP.w + eD)) + eU * (edgeA.w + position.y * edgeB.x);
  ` : ''}
`;

function bendShader(sh: WebGLProgramParametersWithUniforms, front: IUniform<number>, depth: boolean): void {
  sh.uniforms.uEdgeFrames = EDGE_FRAMES;
  sh.uniforms.uEdgeS = EDGE_S;
  sh.uniforms.uEdgeFront = front;
  let vs = sh.vertexShader.replace('#include <common>', `#include <common>\n${BEND_HEAD}`);
  // lit materials: normal first, then position (three's order); the depth shader only has begin_vertex
  if (!depth) {
    vs = vs.replace('#include <beginnormal_vertex>', bendCode(false)).replace('#include <begin_vertex>', /* glsl */ `
      float eD = edgeA.z + position.z * edgeB.y * uEdgeFront + edgeB.w * position.x;
      vec3 transformed = eP.xyz + eR * (eSide * (eP.w + eD)) + eU * (edgeA.w + position.y * edgeB.x);`);
  } else {
    vs = vs.replace('#include <begin_vertex>', bendCode(true));
  }
  sh.vertexShader = vs;
}

/** Wrap a material's onBeforeCompile with the bend (call after any look patch). */
function addBend<T extends MeshStandardMaterial | MeshDepthMaterial>(m: T, key: string, front: IUniform<number>, depth = false): T {
  const prev = m.onBeforeCompile;
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms, r: WebGLRenderer) => {
    prev.call(m, sh, r);
    bendShader(sh, front, depth);
  };
  const prevKey = m.customProgramCacheKey.bind(m);
  m.customProgramCacheKey = () => `${prevKey()}|edge-${key}`;
  return m;
}

/** Depth material for the sun shadow, bent the same way. */
export function edgeDepthMaterial(key: string, front: IUniform<number>): MeshDepthMaterial {
  const m = new MeshDepthMaterial({ depthPacking: RGBADepthPacking });
  return addBend(m, `${key}-depth`, front, true);
}

const COMMON = /* glsl */ `
float edLum(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
vec3 edSafeN(vec3 n) { float l = length(n); return l > 1e-6 ? n / l : vec3(0.0, 1.0, 0.0); }
`;

/** Masks from the baked texture colour (after the map): snow, ice, teal cracks. */
const MASKS = /* glsl */ `
vec3 edC = diffuseColor.rgb;
float edL = edLum(edC);
float edSat = max(edC.r, max(edC.g, edC.b)) - min(edC.r, min(edC.g, edC.b));
vec3 edN = edSafeN(vLookNormalW);
float edSnow = smoothstep(0.55, 0.75, edL) * (1.0 - smoothstep(0.1, 0.2, edSat));
float edCrack = smoothstep(0.04, 0.12, edC.g - edC.b) * smoothstep(0.1, 0.25, edC.g - edC.r);
float edIce = (1.0 - edSnow) * (1.0 - edCrack) * smoothstep(0.03, 0.1, edC.b - edC.r);
float edRecess = 0.0;
`;

/** Sun glints on snow texels + blue-violet snow in shade. Needs edSnow, sfLit. */
const SNOW_FINAL = /* glsl */ `
{
  float alb = max(edLum(diffuseColor.rgb), 0.05);
  float lit = clamp(edLum(outgoingLight) / alb, 0.0, 1.0);
  // soft cool shade, not violet: the art's curbs and caps are near-white pillows
  vec3 shade = mix(mix(vec3(1.0), mix(vec3(0.86, 0.91, 1.0), uSnowShadow, 0.25), uSnowShade), vec3(1.0), smoothstep(0.25, 1.0, lit));
  outgoingLight = mix(outgoingLight, outgoingLight * shade, edSnow);
  // the scene's blue sky light turns snow in shade violet: pull it toward a soft cool grey
  vec3 coolGrey = vec3(edLum(outgoingLight)) * vec3(0.96, 0.99, 1.04);
  outgoingLight = mix(outgoingLight, coolGrey, edSnow * uSnowDesat * (1.0 - smoothstep(0.5, 1.1, lit)));
  float dist = length(vViewPosition);
  if (uSparkle > 0.0 && dist < 40.0 && edSnow > 0.05) {
    vec3 Vv = normalize(vViewPosition);
    #if NUM_DIR_LIGHTS > 0
      vec3 Lv = directionalLights[0].direction;
    #else
      vec3 Lv = normalize((viewMatrix * vec4(0.4, 0.8, -0.3, 0.0)).xyz);
    #endif
    vec3 Hw = normalize((vec4(normalize(Lv + Vv), 0.0) * viewMatrix).xyz);
    vec3 q = vLookWorld * 13.0;
    vec3 cell = floor(q);
    vec3 rnd = lkHash33(cell);
    vec3 f = fract(q) - (0.25 + 0.5 * rnd);
    float dotm = smoothstep(0.1, 0.03, length(f));
    vec3 fn = edSafeN(edN + (lkHash33(cell + 5.17) - 0.5) * 1.25);
    float mirror = pow(clamp(dot(fn, Hw), 0.0, 1.0), 200.0);
    float tw = smoothstep(0.86, 1.0, fract(rnd.y * 13.0 + dot(cameraPosition, vec3(0.31, 0.17, 0.27)) * 0.7 + uLookTime * 0.25 * rnd.z));
    float spark = step(0.5, rnd.x) * dotm * (mirror * 8.0 * lit + tw * 0.8 * (0.35 + 0.65 * lit));
    outgoingLight += vec3(1.0, 0.975, 0.93) * spark * edSnow * uSparkle * (1.0 - smoothstep(20.0, 40.0, dist));
  }
}`;

/** 'canyon': the canyon ice wall segment (Ice Canyon walls): the ice look, keeping more of its teal strata. */
export type EdgeKind = 'ice' | 'rock' | 'snow' | 'canyon';

export interface EdgeLook {
  material: MeshStandardMaterial;
  depth: MeshDepthMaterial;
  /** +1: the model's front (track side) is -z; -1: +z. */
  front: IUniform<number>;
  uniforms: Record<string, IUniform>;
}

/**
 * The kit material for one segment kind, from the GLB's own material (map,
 * roughness/metalness maps kept). The hero and its LOD share it.
 */
export function edgeLook(kind: EdgeKind, src: MeshStandardMaterial, front = 1): EdgeLook {
  const m = src.clone() as MeshStandardMaterial;
  m.name = `edge/${kind}`;
  const iceLike = kind === 'ice' || kind === 'canyon';
  m.envMapIntensity = iceLike ? 1.15 : 0.6;
  const frontU: IUniform<number> = { value: front };
  const C = (c: string) => new Color(c);
  const uniforms: Record<string, IUniform> = {
    uSnowShadow: LOOK_SNOW_SHADOW,
    uSparkle: LOOK_SPARKLE,
    uIceDeep: { value: C(kind === 'canyon' ? '#1a6f8a' : '#3f9cc6') },
    /** Pale ramp for the ice texels (dark .. light texel) and its strength. */
    // canyon walls lean teal-cyan, not the glacier's sky blue
    // canyon: steel-blue ice with pale frosted crests, the luminous cyan comes from the cores and cracks
    uIcePaleLo: { value: C(kind === 'canyon' ? '#4f93ad' : '#9fd2e8') },
    uIcePaleHi: { value: C(kind === 'canyon' ? '#c8ecf2' : '#eef9fd') },
    uIcePale: { value: kind === 'canyon' ? 0.62 : 0.85 },
    /** Cool shade on snow texels (0 = none). */
    uSnowShade: { value: kind === 'snow' ? 0.45 : 0.5 },
    /** Desaturation of snow in shade (0 = as lit). */
    uSnowDesat: { value: kind === 'snow' ? 0.65 : 0.45 },
    uIceCore: { value: C(kind === 'canyon' ? '#33f0e0' : '#3fd8f2') },
    uIceRim: { value: C('#eafcff') },
    uIceDepth: { value: kind === 'canyon' ? 0.3 : 0.22 },
    // canyon ice glows cyan from inside (the canyon walls' luminous columns)
    uIceCoreAmt: { value: kind === 'canyon' ? 0.85 : 0.5 },
    uCrackCol: { value: C('#5ff7e0') },
    uCrackGain: { value: kind === 'canyon' ? 3.6 : 2.4 },
    uRockWarm: { value: C('#fff6ec') },
    uRockCool: { value: C('#eef3fa') },
  };
  const iceColor = /* glsl */ `
  ${MASKS}
  // the baked ice blue is a bit flat and dark: lift it toward glacier blue-white, keep its variation
  {
    // pale blue-white glacier ice from the deep painted blue: the texture's light/dark pattern drives a pale ramp,
    // so its detail stays; only the deepest recesses keep a teal-blue
    float rel = clamp(edL / 0.32, 0.0, 2.0);
    vec3 pale = mix(uIcePaleLo, uIcePaleHi, smoothstep(0.35, 1.5, rel)) * (0.82 + 0.22 * rel);
    edRecess = 1.0 - smoothstep(0.25, 0.7, rel);
    pale = mix(pale, uIceDeep, edRecess * 0.55);
    diffuseColor.rgb = mix(diffuseColor.rgb, pale, edIce * uIcePale);
  }
  `;
  // Ice Canyon walls: the model's painted cyan pulled down to steel-blue (value range lowered, mostly
  // desaturated), dark horizontal strata, frosted pale crests where the face turns up; the luminous cyan
  // comes back as emissive POCKETS in patches (noise mask) plus the painted crack veins
  const canyonColor = /* glsl */ `
  ${MASKS}
  {
    // the canyon walls: a darker, less saturated steel-blue
    vec3 steel = vec3(0.15, 0.24, 0.32);
    vec3 base = steel * (0.42 + 0.95 * edL) + edC * 0.08;
    // strata: 2-3 wide dark bands that wander a little along the wall, clearly darker
    float yb = vLookWorld.y + lkNoise(vLookWorld * 0.05) * 2.0;
    float strata = smoothstep(0.62, 0.86, abs(sin(yb * 0.21))) * 0.72 + smoothstep(0.80, 0.95, abs(sin(yb * 0.47 + 1.3))) * 0.4;
    base *= 1.0 - min(0.82, strata);
    // frosted crests: up-facing texels and the snow mask go pale
    float crest = max(edSnow, smoothstep(0.3, 0.7, edN.y));
    diffuseColor.rgb = mix(base, vec3(0.84, 0.93, 0.97) * (0.85 + 0.25 * edL), crest);
    edIce = (1.0 - crest) * (1.0 - edCrack);
    edRecess = 1.0 - smoothstep(0.25, 0.6, edL / 0.32);
  }
  `;
  const canyonEmissive = /* glsl */ `
  {
    float ph = dot(vLookWorld, vec3(0.071, 0.113, 0.053));
    float pulse = 0.6 + 0.4 * (0.5 + 0.5 * sin(uLookTime * 0.85 - ph));
    // brighter crack veins
    totalEmissiveRadiance += uCrackCol * edCrack * uCrackGain * 1.45 * pulse;
    // larger glowing pockets in patches (noise only, no extra texture read), with small bright bubble flecks
    float pk = lkNoise(vLookWorld * vec3(0.065, 0.095, 0.065) + 7.0);
    float pocket = smoothstep(0.6, 0.8, pk) * edIce;
    float fleck = smoothstep(0.82, 0.9, lkNoise(vLookWorld * 2.3 + 3.1)) * smoothstep(0.66, 0.86, pk);
    totalEmissiveRadiance += uIceCore * (pocket * 1.7 + fleck * edIce * 2.6) * pulse;
  }`;
  const rockColor = /* glsl */ `
  ${MASKS}
  {
    // keep the painted rock; only big, gentle warm / cool masses on top so long cliffs never repeat
    float big = lkFbm(vLookWorld * 0.025 + 3.0);
    vec3 tint = mix(uRockCool, uRockWarm, smoothstep(0.3, 0.7, big));
    // the painted rock read from a blurry mip as well: soft masses up close, not cobbles
    #ifdef USE_MAP
      vec3 edSoft = texture2D(map, vMapUv, 3.2).rgb;
      edC = mix(edSoft, edC, 0.3);
    #endif
    diffuseColor.rgb = mix(edC * tint * (0.94 + 0.12 * lkNoise(vLookWorld * 0.06)), edC, edSnow);
  }
  `;
  const snowColor = /* glsl */ `
  ${MASKS}
  edSnow = max(edSnow, 0.85);
  // the baked foam is pale blue: keep its soft shading, lift it to the road's white
  diffuseColor.rgb = mix(vec3(edL), edC, 0.45) * vec3(1.0, 1.0, 1.02) * 1.12;
  `;
  const iceRough = 'roughnessFactor = mix(roughnessFactor, 0.07, edIce); roughnessFactor = mix(roughnessFactor, 0.85, edSnow);';
  const iceEmissive = /* glsl */ `
  {
    float ph = dot(vLookWorld, vec3(0.071, 0.113, 0.053));
    float pulse = 0.5 + 0.5 * sin(uLookTime * 0.85 - ph);
    pulse = 0.6 + 0.6 * pulse * pulse;
    totalEmissiveRadiance += uCrackCol * edCrack * uCrackGain * pulse;
    // a soft cyan glow only deep in the recesses between the blocks
    totalEmissiveRadiance += uIceCore * edRecess * edIce * 0.14 * (0.8 + 0.2 * pulse);
  }`;
  const iceFinal = /* glsl */ `
  {
    vec3 sfIrr = (reflectedLight.directDiffuse + reflectedLight.indirectDiffuse) / max(diffuseColor.rgb, vec3(0.02));
    float light = clamp(edLum(sfIrr), 0.0, 4.0);
    vec3 Vv = normalize(vViewPosition);
    float ndv = clamp(dot(normal, Vv), 0.0, 1.0);
    // fake depth: looking straight into clear ice shows a deeper teal, with a cyan glow low in the block
    vec3 inner = uIceDeep * (0.35 + 0.65 * light) + uIceCore * uIceCoreAmt * edRecess * (0.6 + 0.4 * lkNoise(vLookWorld * 0.15));
    outgoingLight = mix(outgoingLight, outgoingLight * 0.55 + inner, edIce * uIceDepth * pow(ndv, 0.9));
    outgoingLight += uIceRim * pow(1.0 - ndv, 3.0) * edIce * 0.45 * (0.45 + 0.55 * light);
  }
  ${SNOW_FINAL}`;
  applyPatch(m, {
    key: `edge-${kind}`,
    worldNormal: true,
    uniforms,
    fragHead: COMMON,
    fragColor: kind === 'canyon' ? canyonColor : iceLike ? iceColor : kind === 'rock' ? rockColor : snowColor,
    fragRoughness: kind === 'snow' ? 'roughnessFactor = max(roughnessFactor, 0.8);' : iceRough,
    ...(iceLike ? { fragEmissive: kind === 'canyon' ? canyonEmissive : iceEmissive } : {}),
    fragFinal: iceLike ? iceFinal : SNOW_FINAL,
  });
  addBend(m, kind, frontU);
  return { material: m, depth: edgeDepthMaterial(kind, frontU), front: frontU, uniforms };
}
