/**
 * Ice wall materials (MAT.canyonIce, MAT.glacier): carved glacier ice as in
 * the main downhill. Smooth, glossy, rounded columns; a frosty pale surface over a
 * deep teal core; bright tops, deeper bases; a soft fresnel rim on every
 * column edge. The Canyon_IceWall texture is only a soft, large-scale
 * break-up (sampled from blurred mips), never fine crinkles.
 *
 *  - canyon: dark horizontal strata bands, glowing teal pockets with trapped
 *    bubbles (seen with parallax), and a thin web of teal cracks, pulsing slowly.
 *  - glacier: pale luminous blue-white columns with a glowing cyan core in the
 *    recesses, faint horizontal ripples, snow on top.
 *
 * Shape comes from the geometry (render/walls fluteWall) through the
 * `wallFlute` attribute; meshes without it get the same ice with world-space
 * variation instead of crest / recess shading. Depth is faked in the shader
 * (no transmission). High adds the parallax inner layer, the bubbles and the
 * sun glint (define SURF_HIGH).
 *
 * Cost:
 *  - the roughness map is never read here (the walls take their roughness from
 *    the frost mask), so the triplanar fetches only albedo and normal;
 *  - past uDetailNear the triplanar weights are trimmed (wlFar): a projection
 *    under 34 % weight at full distance is dropped and the rest renormalised,
 *    so most far wall pixels fetch one projection instead of two or three;
 *    within uDetailNear (30 m) the weights are exactly as before;
 *  - High's finer crack forks fade out between 35 and 55 m (their lines are
 *    sub-pixel there) and are not computed beyond.
 * Define WALL_SLOW brings back the old path (A/B tests only).
 */
import { Color, MeshStandardMaterial, Vector3 } from 'three';
import type { IUniform } from 'three';
import { applyPatch } from './core';
import type { Patch } from './core';
import { surfTex } from './textures';

export type WallKind = 'canyon' | 'glacier';

/** The wall program: shared GLSL, per-kind uniforms. */
export const WALL_HEAD = /* glsl */ `
varying vec4 vFlute;
// thin crack web: irregular branching lines, mostly vertical down the columns. Cell edges of a
// heavily warped, vertically stretched Voronoi; only a sparse subset of edges is kept (vertical ones far
// more often), so no closed cells show; width and brightness vary along each line; lines stay ~1-2 px wide.
float wlCrackLayer(vec2 p, float keepV, float keepH, float seed) {
  // two warp scales: big bends plus a jagged zigzag, so no line runs straight
  vec2 warp = vec2(lkFbm(vec3(p * 0.8, seed)), lkFbm(vec3(p * 0.8, seed + 4.0))) - 0.5;
  vec2 jag = vec2(lkNoise(vec3(p * 3.1, seed + 6.0)), lkNoise(vec3(p * 3.1, seed + 8.0))) - 0.5;
  vec2 q = p + warp * vec2(1.8, 1.0) + jag * 0.32;
  vec2 ci = floor(q), cf = fract(q);
  float d1 = 8.0, d2 = 8.0;
  vec2 i1 = vec2(0.0), i2 = vec2(0.0);
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 g = vec2(float(x), float(y));
    vec2 r = g + lkHash33(vec3(ci + g, seed + 1.7)).xy - cf;
    float d = dot(r, r);
    if (d < d1) { d2 = d1; i2 = i1; d1 = d; i1 = ci + g; } else if (d < d2) { d2 = d; i2 = ci + g; }
  }
  float e = sqrt(d2) - sqrt(d1);
  // one random number per edge (the same from both sides), then keep few: side-by-side cells make vertical edges
  float eh = lkHash13(vec3(i1 + i2, dot(abs(i1 - i2), vec2(1.7, 3.1)) + seed));
  float keep = step(eh, abs(i1.x - i2.x) > 0.5 ? keepV : keepH);
  float fw = fwidth(e);
  float wid = 0.006 + 0.03 * lkNoise(vec3(q * 2.2, seed + 9.0));
  float line = (1.0 - smoothstep(0.0, wid + fw * 1.5, e)) * clamp(0.08 / (fw + 0.04), 0.0, 1.0) * keep;
  return line * (0.35 + 0.9 * lkNoise(vec3(q * vec2(1.0, 3.0), seed + 2.0)));
}
float wlCracks(vec2 p, float fork) {
  float c = wlCrackLayer(p, 0.5, 0.22, 1.0);
  #ifdef SURF_HIGH
    // smaller forks off the main cracks (faded out with distance: \`fork\`)
    if (fork > 0.0) c = max(c, wlCrackLayer(p * vec2(2.2, 2.2) + 3.7, 0.38, 0.2, 7.0) * 0.75 * fork);
  #endif
  return c;
}
// triplanar albedo + normal (the walls never read the roughness map)
vec3 wlTriAN(sampler2D A, sampler2D N, vec3 p, vec3 dpx, vec3 dpy, vec3 w, out vec3 dn) {
  vec3 o = vec3(0.0); dn = vec3(0.0); float ws = 0.0;
  if (w.x > 0.03) {
    vec2 uv = vec2(p.z, -p.y); vec2 gx = vec2(dpx.z, -dpx.y); vec2 gy = vec2(dpy.z, -dpy.y);
    vec2 t = sfNrm(textureGrad(N, uv, gx, gy));
    o += textureGrad(A, uv, gx, gy).rgb * w.x; dn += vec3(0.0, t.y, t.x) * w.x; ws += w.x;
  }
  if (w.y > 0.03) {
    vec2 uv = p.xz; vec2 gx = dpx.xz; vec2 gy = dpy.xz;
    vec2 t = sfNrm(textureGrad(N, uv, gx, gy));
    o += textureGrad(A, uv, gx, gy).rgb * w.y; dn += vec3(t.x, 0.0, -t.y) * w.y; ws += w.y;
  }
  if (w.z > 0.03) {
    vec2 uv = vec2(p.x, -p.y); vec2 gx = vec2(dpx.x, -dpx.y); vec2 gy = vec2(dpy.x, -dpy.y);
    vec2 t = sfNrm(textureGrad(N, uv, gx, gy));
    o += textureGrad(A, uv, gx, gy).rgb * w.z; dn += vec3(t.x, t.y, 0.0) * w.z; ws += w.z;
  }
  ws = max(ws, 1e-4);
  dn /= ws;
  return o / ws;
}
// bubbles frozen in the ice: spheres in 3-D cells, cut by the surface into discs of many sizes
float wlBubbles(vec3 p) {
  vec3 c = floor(p);
  vec3 r = lkHash33(c + 17.0);
  vec3 f = fract(p) - (0.3 + 0.4 * r);
  float rad = 0.07 + 0.16 * r.z * r.z;
  float d = length(f);
  float disc = smoothstep(rad, rad * 0.8, d);
  float ring = smoothstep(rad * 0.55, rad * 0.95, d) * disc;
  float hl = smoothstep(rad * 0.4, 0.0, length(f.xy + vec2(rad * 0.4, -rad * 0.4)));
  return (disc * 0.18 + ring * 0.9 + hl * disc * 0.7) * step(r.x, 0.42);
}
`;

const WALL_VERT_HEAD = 'attribute vec4 wallFlute;\nvarying vec4 vFlute;';
const WALL_VERT_MAIN = 'vFlute = wallFlute;';

const WALL_COLOR = /* glsl */ `
vec3 sfGN = sfSafeN(vLookNormalW) * (gl_FrontFacing ? 1.0 : -1.0);
vec3 sfDn = vec3(0.0);
float sfRgh = 0.5;
vec3 sfCrack = vec3(0.0);
// flute data: has = 1 on fluted strips, wF = face weight, crest 1 on a column's crest .. 0 in a crease
float wlHas = step(vFlute.w, 0.75);
float wlF = wlHas * (1.0 - 2.0 * clamp(vFlute.w, 0.0, 0.5));
float wlX = fract(vFlute.z);
float wlId = floor(vFlute.z);
float wlCrest = 1.0 - pow(abs(wlX * 2.0 - 1.0), 2.2);
float wlRec = (1.0 - wlCrest) * wlF;
vec3 wlRnd = lkHash33(vec3(wlId, 3.1, 7.7));
// height above the road-side foot (flute data), world height otherwise
float wlH = mix(vLookWorld.y - uWallBaseY, vFlute.y, wlHas);
float wlS = mix(dot(vLookWorld.xz, vec2(0.7071)), vFlute.x, wlHas);
float wlHN = clamp(wlH / uWallH, 0.0, 1.0);
float wlBand = 0.0;
float wlFrost = 0.0;
// crisp surface detail near and at mid range; only far away does it fade to a soft break-up
float wlFar = smoothstep(uDetailNear, uDetailFar, length(vViewPosition));
vec3 wlW = sfTriW(sfGN, 4.0);
#ifndef WALL_SLOW
// far walls: drop the weak projections (unchanged within uDetailNear, where wlFar = 0)
wlW = max(wlW - 0.34 * wlFar, 0.0);
wlW /= max(wlW.x + wlW.y + wlW.z, 1e-5);
#endif
{
  vec3 ps = vLookWorld * uIceScale;
  vec3 dpx = dFdx(ps), dpy = dFdy(ps);
  vec3 w = wlW;
  vec3 dn;
  // blurred: the texture is a soft large-scale break-up, not crinkles
  float wlBlur = mix(1.0, uBlur, wlFar);
  #ifdef WALL_SLOW
  vec4 ca = sfTri(tCanA, tCanN, tCanR, ps, dpx * wlBlur, dpy * wlBlur, w, dn);
  #else
  vec4 ca = vec4(wlTriAN(tCanA, tCanN, ps, dpx * wlBlur, dpy * wlBlur, w, dn), 0.0);
  #endif
  sfCrack = sfTriA(tCanE, ps, dpx, dpy, w);
  float brk = clamp(sfLum(ca.rgb) / uCanLum, 0.4, 1.8);

  // soft vertical streaks down each column, and (glacier) faint horizontal ripples
  float streak = lkNoise(vec3(wlS * 0.55, wlH * 0.035, wlId * 1.7));
  float ripple = 0.5 + 0.5 * sin(wlH * 1.7 + lkNoise(vec3(wlS * 0.08, wlH * 0.2, 2.0)) * 5.0);
  // macro variation: some columns paler, some deeper
  float mac = lkNoise(vLookWorld * 0.035 + 4.0);

  // without flute data: a soft world-space pseudo-crest so tunnels and pillars are not flat
  float crest = mix(smoothstep(0.25, 0.75, lkNoise(vLookWorld * vec3(0.18, 0.04, 0.18))), wlCrest, wlF);

  // frosty surface over deeper ice: frost on crests and toward the top, deep in creases and at the base
  wlFrost = clamp(uFrostBase + uFrostCrest * crest + uFrostTop * wlHN + (mac - 0.5) * 0.3 + (streak - 0.5) * 0.25, 0.0, 1.0);
  vec3 body = mix(uDeep, uBody, smoothstep(-0.15, 0.75, wlHN) * (0.55 + 0.45 * crest));
  vec3 alb = mix(body, uFrost, wlFrost);
  alb *= mix(1.0, brk, mix(uBreakNear, uBreak, wlFar)) * (1.0 + (ripple - 0.5) * uRipple * crest);

  // strata: dark sediment bands made of several thin lines, slightly wavy along the wall
  if (uStrata > 0.0) {
    float bh = wlH + sin(wlS * 0.021 + 1.3) * 1.4 + (lkNoise(vec3(wlS * 0.06, wlH * 0.1, 5.0)) - 0.5) * 1.6;
    // each band is a dark double band (two dark layers with a thin lighter gap), as in the canyon walls
    float b1 = exp(-pow((bh - uBand1.x - uBand1.y * 0.55) / (uBand1.y * 0.5), 2.0)) + exp(-pow((bh - uBand1.x + uBand1.y * 0.55) / (uBand1.y * 0.45), 2.0)) * 0.9;
    float b2 = exp(-pow((bh - uBand2.x - uBand2.y * 0.55) / (uBand2.y * 0.5), 2.0)) + exp(-pow((bh - uBand2.x + uBand2.y * 0.55) / (uBand2.y * 0.45), 2.0)) * 0.9;
    float lines = 0.85 + 0.15 * sin(bh * 5.1 + lkNoise(vec3(wlS * 0.15, bh * 0.5, 9.0)) * 3.0);
    wlBand = clamp((b1 + b2 * 0.95) * lines * 1.2, 0.0, 1.0) * uStrata;
    alb = mix(alb, uBandCol, wlBand);
  }

  // snow on the tops of the walls
  float snow = smoothstep(0.5, 0.78, sfGN.y + (lkNoise(vLookWorld * 0.4) - 0.5) * 0.2) * uSnowTop;
  alb = mix(alb, vec3(0.93, 0.96, 1.0), snow);
  wlFrost = max(wlFrost, snow);

  // the track's vertex colours (floors, plateaus, lake beds) away from the fluted faces
  vec3 vc = diffuseColor.rgb;
  diffuseColor.rgb = mix(mix(alb, alb * vc / uVcMean, uVcTint), vc, wlHas * (1.0 - wlF) * (1.0 - snow));
  sfDn = dn * mix(uIceNrmNear, uIceNrm, wlFar);
  sfRgh = mix(uGloss, uFrostRough, wlFrost);
}
`;

const WALL_ROUGH = 'roughnessFactor = clamp(sfRgh, 0.04, 1.0);';

const NORMAL_FROM_WORLD = /* glsl */ `
{
  vec3 sfNW = sfSafeN(sfGN + sfDn);
  normal = normalize((viewMatrix * vec4(sfNW, 0.0)).xyz);
}`;

const WALL_EMISSIVE = /* glsl */ `
float wlPocket = 0.0;
{
  float t = uLookTime;
  float ph = dot(vLookWorld, vec3(0.071, 0.113, 0.053));
  float pulse = 0.5 + 0.5 * sin(t * 0.85 - ph);
  pulse = 0.66 + 0.5 * pulse * pulse;
  vec3 V = normalize(vLookWorld - cameraPosition);
  // glowing pockets deep in the ice (seen with parallax), mostly in the recesses
  if (uPocket > 0.0) {
    vec3 q = (vLookWorld + V * 1.6) * 0.22 + vec3(uSeed, 0.0, 0.0);
    #ifdef SURF_LOW
    float n = 0.5 + (lkNoise(q) - 0.5) * 0.8;
    #else
    float n = lkFbm(q);
    #endif
    // soft glowing cloud: wide falloff, brighter core, wispy inside
    float soft = smoothstep(0.64, 0.84, n + wlRec * 0.05 - wlBand * 0.6) * uPocket;
    #ifdef SURF_LOW
    float wisp = 1.0;
    #else
    float wisp = 0.55 + 0.9 * lkNoise(q * 4.0 + vec3(0.0, t * 0.05, 0.0));
    #endif
    wlPocket = soft;
    vec3 glow = uPocketCol * (soft * soft * wisp + smoothstep(0.7, 0.86, n) * 0.6);
    #ifdef SURF_HIGH
      // bubbles trapped in and around the pockets, at two depths
      float bub = wlBubbles((vLookWorld + V * 0.5) * 1.1) + wlBubbles((vLookWorld + V * 1.2) * 1.8 + 9.0) * 0.7;
      glow += vec3(0.75, 1.0, 0.98) * bub * smoothstep(0.02, 0.4, soft) * uBubbleAmt;
    #endif
    totalEmissiveRadiance += glow * pulse * uPocketGain;
  }
  // core glow in the recesses between columns (glacier: cyan core)
  totalEmissiveRadiance += uGlowCol * pow(wlRec, 1.6) * (0.55 + 0.45 * sin(wlHN * 3.1)) * uGlowAmt * (0.8 + 0.2 * pulse);
  // thin web of cracks: only the bright cores of the crack map, in patches and near the pockets
  float ck = max(sfCrack.r, max(sfCrack.g, sfCrack.b));
  float web = smoothstep(0.25, 0.5, lkNoise(vLookWorld * 0.045 + 2.0)) + wlPocket * 1.5;
  totalEmissiveRadiance += sfCrack * smoothstep(0.42, 0.9, ck) * uCrackCol * uCrackGain * clamp(web, 0.0, 1.0) * pulse * (1.0 - wlBand);
  #ifdef SURF_LOW
  if (false) {
  #else
  if (uCrackWeb > 0.0) {
  #endif
    #ifdef WALL_SLOW
    float cw = wlCracks(vec2(wlS, wlH) * vec2(0.26, 0.13) + uSeed, 1.0);
    #else
    float cw = wlCracks(vec2(wlS, wlH) * vec2(0.26, 0.13) + uSeed, 1.0 - smoothstep(35.0, 55.0, length(vViewPosition)));
    #endif
    float webPatch = smoothstep(0.4, 0.65, lkNoise(vLookWorld * 0.03 + 6.0)) + wlPocket * 1.5;
    totalEmissiveRadiance += uCrackCol * cw * uCrackWeb * clamp(webPatch, 0.0, 1.0) * pulse * (1.0 - wlBand) * mix(1.0, 0.6, wlRec);
  }
}
`;

const WALL_FINAL = /* glsl */ `
{
  vec3 sfIrr = (reflectedLight.directDiffuse + reflectedLight.indirectDiffuse) / max(diffuseColor.rgb, vec3(0.02));
  float sfLight = clamp(sfLum(sfIrr), 0.0, 4.0);
  vec3 Vv = normalize(vViewPosition);
  float ndv = saturate(dot(normal, Vv));
  float fres = pow(1.0 - ndv, 3.0);
  // sky reflections tinted toward the ice (a blue sky in a glossy wall at grazing angles swamps it otherwise)
  outgoingLight += reflectedLight.indirectSpecular * (uEnvSpec - 1.0);
  // depth: looking into clear ice shows a deeper, cloudy teal core (parallax layer on High)
  float cloud = 0.5;
  #ifdef SURF_HIGH
  {
    vec3 V = normalize(vLookWorld - cameraPosition);
    vec3 pin = (vLookWorld + V * uInnerDepth) * uIceScale * 0.6 + vec3(0.37, 0.11, 0.53);
    vec3 dpx = dFdx(pin), dpy = dFdy(pin);
    #ifdef WALL_SLOW
    cloud = sfLum(sfTriA(tCanA, pin, dpx * uBlur, dpy * uBlur, sfTriW(sfGN, 4.0))) / uCanLum * 0.5;
    #else
    cloud = sfLum(sfTriA(tCanA, pin, dpx * uBlur, dpy * uBlur, wlW)) / uCanLum * 0.5;
    #endif
  }
  #endif
  vec3 inner = mix(uDeep, uBody, 0.35 + 0.5 * cloud + 0.3 * wlHN) * (0.3 + 0.7 * sfLight) * (1.0 - wlBand * 0.7);
  float clear = uSSS * pow(ndv, 0.8) * (1.0 - wlFrost * 0.75);
  outgoingLight = mix(outgoingLight, outgoingLight * 0.55 + inner, clear);
  outgoingLight *= 1.0 - wlBand * uBandDark;
  // soft milky rim on every column edge, brighter toward the top
  outgoingLight += uRimCol * fres * uRimAmt * (0.4 + 0.6 * sfLight) * (0.7 + 0.3 * wlHN);
  #ifndef SURF_LOW
  // graphics pass: rippling light on the walls, as if thrown up by water and glossy ice below (two drifting
  // noise layers, their difference sharpened into bright lines), on the upright faces
  if (uCaustic > 0.0) {
    vec3 cp = vLookWorld * vec3(0.16, 0.11, 0.16);
    float t = uLookTime;
    float n1 = lkNoise(cp + vec3(t * 0.21, t * 0.07, -t * 0.13));
    float n2 = lkNoise(cp * 1.7 + vec3(-t * 0.17, t * 0.11, t * 0.19) + 4.0);
    float caus = pow(max(1.0 - abs(n1 - n2) * 2.4, 0.0), 6.0);
    float upright = 1.0 - abs(sfGN.y);
    outgoingLight += uCausticCol * caus * upright * uCaustic * (0.5 + 0.5 * sfLight);
  }
  #endif
  #ifdef SURF_HIGH
  // glints: tiny facets in the ice catch the light as the camera moves (pillars, walls, the arches)
  if (uWallGlint > 0.0) {
    float dist = length(vViewPosition);
    if (dist < 60.0) {
      vec3 q = vLookWorld * 4.0;
      vec3 cell = floor(q);
      vec3 rnd = lkHash33(cell);
      float d = length(fract(q) - 0.5 - (rnd - 0.5) * 0.6);
      float dotm = smoothstep(0.09, 0.02, d) * step(0.82, rnd.x);
      float tw = smoothstep(0.88, 1.0, fract(rnd.y * 11.0 + dot(cameraPosition, vec3(0.23, 0.31, 0.17)) * 0.6 + uLookTime * 0.3 * rnd.z));
      outgoingLight += vec3(1.0, 0.99, 0.95) * dotm * tw * uWallGlint * (1.0 - smoothstep(25.0, 60.0, dist)) * (0.4 + 0.6 * sfLight);
    }
  }
  #endif
}`;

interface WallPreset {
  frost: string; body: string; deep: string; rim: string; glow: string; glowAmt: number;
  frostBase: number; frostCrest: number; frostTop: number;
  strata: number; band1: [number, number]; band2: [number, number]; bandCol: string;
  pocket: number; pocketCol: string; pocketGain: number; bubble: number;
  crackCol: string; crackGain: number; snowTop: number; wallH: number;
  sss: number; rimAmt: number; ripple: number; vcTint: number;
  /** Multiplier on the environment reflection (rgb). */
  envSpec: [number, number, number];
}

const PRESETS: Record<WallKind, WallPreset> = {
  canyon: {
    // the canyon walls (POLISH wall round): a darker, less saturated steel-blue body, pale frosted crests, two wide dark
    // strata bands, bigger glowing pockets with bubbles and brighter crack veins
    frost: '#dcecf2', body: '#2c6074', deep: '#0c3344', rim: '#e4fbff', glow: '#33e6e0', glowAmt: 0.24,
    frostBase: 0.08, frostCrest: 0.55, frostTop: 0.3,
    strata: 1, band1: [3.6, 2.6], band2: [11, 3.0], bandCol: '#061821',
    pocket: 1, pocketCol: '#2fe6cf', pocketGain: 1.35, bubble: 3.4,
    crackCol: '#6ffff0', crackGain: 6.4, snowTop: 0.8, wallH: 30,
    sss: 0.62, rimAmt: 0.7, ripple: 0.05, vcTint: 0.0, envSpec: [0.7, 0.82, 0.86],
  },
  glacier: {
    frost: '#e9f7fc', body: '#79b9d6', deep: '#1c6f9c', rim: '#f4fdff', glow: '#2fd2f5', glowAmt: 0.9,
    frostBase: 0.08, frostCrest: 0.55, frostTop: 0.25,
    strata: 0, band1: [8, 1], band2: [14, 1], bandCol: '#3b6f8c',
    pocket: 0, pocketCol: '#5ff0ff', pocketGain: 0, bubble: 0,
    crackCol: '#bff6ff', crackGain: 0.5, snowTop: 1, wallH: 20,
    sss: 0.5, rimAmt: 0.75, ripple: 0.14, vcTint: 0.15, envSpec: [0.9, 0.9, 0.85],
  },
};

/** The uniforms of one wall material (tweak per kind; `wallUniforms(MAT.canyonIce)` in the lab). */
export type WallUniforms = Record<string, IUniform>;
const UNIFORMS = new WeakMap<MeshStandardMaterial, WallUniforms>();
export function wallUniforms(m: MeshStandardMaterial): WallUniforms | undefined {
  return UNIFORMS.get(m);
}

export interface WallBuild {
  defines: () => Record<string, string>;
  onCompile: NonNullable<Patch['onCompile']>;
  /** Shared surface GLSL (triplanar helpers). */
  head: string;
  name?: string;
}

export function makeIceWall(kind: WallKind, b: WallBuild): MeshStandardMaterial {
  const name = b.name ?? `look/${kind === 'canyon' ? 'canyon-ice' : 'glacier'}`;
  const p = PRESETS[kind];
  const m = new MeshStandardMaterial({ name, color: new Color('#ffffff'), roughness: 0.2, metalness: 0, envMapIntensity: kind === 'canyon' ? 1.0 : 1.1 });
  const C = (c: string) => new Color(c);
  const uniforms: WallUniforms = {
    tCanA: surfTex('canyon-ice', 'albedo'), tCanN: surfTex('canyon-ice', 'normal'), tCanR: surfTex('canyon-ice', 'rough'),
    tCanE: surfTex('canyon-ice', 'emissive'),
    uIceScale: { value: 1 / 26 },
    /** Mip blur of the break-up texture (gradient scale). */
    uBlur: { value: 3 },
    uCanLum: { value: 0.3 },
    uBreak: { value: kind === 'canyon' ? 0.3 : 0.15 },
    /** Texture detail and normal strength within uDetailNear (m), fading to uBreak / uIceNrm by uDetailFar. */
    uBreakNear: { value: kind === 'canyon' ? 0.4 : 0.3 },
    uIceNrm: { value: 0.08 },
    uIceNrmNear: { value: kind === 'canyon' ? 0.16 : 0.14 },
    uDetailNear: { value: 30 },
    uDetailFar: { value: 110 },
    uFrost: { value: C(p.frost) }, uBody: { value: C(p.body) }, uDeep: { value: C(p.deep) },
    uFrostBase: { value: p.frostBase }, uFrostCrest: { value: p.frostCrest }, uFrostTop: { value: p.frostTop },
    uRipple: { value: p.ripple },
    uStrata: { value: p.strata }, uBand1: { value: new Vector3(...p.band1, 0) }, uBand2: { value: new Vector3(...p.band2, 0) }, uBandCol: { value: C(p.bandCol) },
    uSnowTop: { value: p.snowTop },
    uWallH: { value: p.wallH }, uWallBaseY: { value: 0 },
    uVcMean: { value: new Vector3(0.3, 0.55, 0.72) }, uVcTint: { value: p.vcTint },
    uGloss: { value: 0.1 }, uFrostRough: { value: 0.42 },
    uPocket: { value: p.pocket }, uPocketCol: { value: C(p.pocketCol) }, uPocketGain: { value: p.pocketGain }, uBubbleAmt: { value: p.bubble },
    uSeed: { value: kind === 'canyon' ? 3.7 : 1.3 },
    uCaustic: { value: kind === 'canyon' ? 0.55 : 0.22 },
    uCausticCol: { value: new Color(kind === 'canyon' ? '#8ff6ff' : '#c4f2ff') },
    uWallGlint: { value: kind === 'canyon' ? 2.2 : 1.4 },
    uGlowCol: { value: C(p.glow) }, uGlowAmt: { value: p.glowAmt },
    uCrackCol: { value: C(p.crackCol) }, uCrackGain: { value: p.crackGain },
    uInnerDepth: { value: 2.2 },
    uSSS: { value: p.sss },
    uRimCol: { value: C(p.rim) }, uRimAmt: { value: p.rimAmt },
    uEnvSpec: { value: new Vector3(...p.envSpec) },
    /** Procedural crack web brightness (0 = off) and how much the strata darken the final colour. */
    uCrackWeb: { value: kind === 'canyon' ? 1.1 : 0 },
    uBandDark: { value: 0.85 },
  };
  UNIFORMS.set(m, uniforms);
  applyPatch(m, {
    key: `wall-${kind}`,
    worldNormal: true,
    onCompile: b.onCompile,
    defines: b.defines,
    uniforms,
    vertHead: WALL_VERT_HEAD,
    vertMain: WALL_VERT_MAIN,
    fragHead: b.head + WALL_HEAD,
    fragColor: WALL_COLOR,
    fragRoughness: WALL_ROUGH,
    fragNormal: NORMAL_FROM_WORLD,
    fragEmissive: WALL_EMISSIVE,
    fragFinal: WALL_FINAL,
  });
  return m;
}
