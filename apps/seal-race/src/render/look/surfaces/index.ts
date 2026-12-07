/**
 * Textured surfaces built on the texture sets (public/textures/*.ktx2):
 *
 *  - terrain (snow / snowGround / rockCliff): world-space snow from two
 *    rotated layers of Snow_Ground (its ripples run one way, so large soft
 *    patches turn them), big soft brightness drifts, side projections on steep
 *    faces, Snowy_Rock_Cliff triplanar on steep slopes or everywhere (cliffs),
 *    and sun glints that follow the camera (each glint is a tiny mirror facet).
 *  - riverIce: Frozen_River_Ice on top; under it a slowly drifting deep layer
 *    (caustics, schools of fish shadows, trapped bubbles) seen with parallax;
 *    planar reflections of seals, walls and sky on High, env map on Medium.
 *  - canyonIce: Canyon_IceWall triplanar, a deeper parallax copy inside for
 *    thickness, a fresnel rim, and only the teal cracks (emissive map) glowing
 *    with a slow, gentle pulse.
 *  - glacier detail: the same ice textures, toned down, added to MAT.glacier.
 *
 * Everything is world space: no UVs needed, road and terrain line up, and the
 * same material can be shared by any mesh. One program per kind; High adds the
 * second layers, side projections and reflections (define SURF_HIGH).
 */
import { Color, MeshStandardMaterial, Vector3 } from 'three';
import type { IUniform, Material } from 'three';
import { LOOK_TIME, applyPatch, definedMaterials, refreshDefines } from './core';
import type { Patch } from './core';
import { ensureSurfaceTextures, surfTex } from './textures';
import { REFL, reflectBeforeRender, setReflectionsEnabled } from './reflection';
import { makeIceWall } from './walls';

export type SurfaceQuality = 'high' | 'medium' | 'low';
let quality: SurfaceQuality = 'high';
const defines = (): Record<string, string> => (quality === 'high' ? { SURF_HIGH: '' } : quality === 'low' ? { SURF_LOW: '' } : {});

/**
 * High: second texture layers, side projections on steep snow, the inner ice
 * layer, a second fish school and planar reflections. Medium: one layer each,
 * env-map reflections only. Low (SURF_LOW): Medium without the snow glints, the
 * near/far snow blend patches, the triplanar blend (one projection per pixel, the
 * dominant axis), the canyon crack web and the frozen bubbles; the pockets glow
 * from one noise octave. Called by the look's quality switch.
 */
export function setSurfaceQuality(q: SurfaceQuality, reflections = q === 'high'): void {
  setReflectionsEnabled(reflections);
  if (q === quality) return;
  quality = q;
  for (const m of definedMaterials) refreshDefines(m);
}

export function surfaceQuality(): SurfaceQuality {
  return quality;
}

const onCompile = ensureSurfaceTextures;

// ------------------------------------------------------------------ shared GLSL
const SURF_GLSL = /* glsl */ `
#if defined( USE_COLOR_ALPHA ) || defined( USE_COLOR ) || defined( USE_INSTANCING_COLOR ) || defined( USE_BATCHING_COLOR )
  #define SF_VCOLOR
#endif
// degenerate triangles give zero normals: never normalize a zero vector (NaN would bloom over the screen)
vec3 sfSafeN(vec3 n) { float l = length(n); return l > 1e-6 ? n / l : vec3(0.0, 1.0, 0.0); }
mat2 sfRot(float a) { float c = cos(a), s = sin(a); return mat2(c, s, -s, c); }
#ifdef SURF_LOW
// Low: one projection per pixel (the dominant axis): a third of the texture fetches, a hard seam on 45-degree faces
vec3 sfTriW(vec3 n, float k) { vec3 a = abs(n); return a.x >= a.y && a.x >= a.z ? vec3(1.0, 0.0, 0.0) : a.y >= a.z ? vec3(0.0, 1.0, 0.0) : vec3(0.0, 0.0, 1.0); }
#else
vec3 sfTriW(vec3 n, float k) { vec3 w = pow(abs(n), vec3(k)); return w / max(w.x + w.y + w.z, 1e-5); }
#endif
vec2 sfNrm(vec4 t) { return vec2(t.r, t.a) * 2.0 - 1.0; }
float sfLum(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }

// One ground (top-down) layer: uv = rot(a) * xz * s + off. Returns albedo; dn = world-space
// normal offset (tangent-space x/y mapped onto the rotated texture axes), r = roughness.
vec3 sfGround(sampler2D A, sampler2D N, sampler2D R, vec2 g, float a, float s, vec2 off, vec2 gdx, vec2 gdy, out vec3 dn, out float r) {
  mat2 M = sfRot(a);
  vec2 uv = M * g * s + off;
  vec2 dx = M * gdx * s, dy = M * gdy * s;
  vec2 t = sfNrm(textureGrad(N, uv, dx, dy));
  r = textureGrad(R, uv, dx, dy).r;
  vec2 Tg = sfRot(-a) * vec2(1.0, 0.0);
  vec2 Bg = sfRot(-a) * vec2(0.0, -1.0);
  dn = vec3(Tg.x, 0.0, Tg.y) * t.x + vec3(Bg.x, 0.0, Bg.y) * t.y;
  return textureGrad(A, uv, dx, dy).rgb;
}

// Triplanar (p = scaled world position; gradients from outside any branch). rgb = albedo,
// a = roughness; dn = world-space normal offset. Sides keep the texture upright (+Y up).
vec4 sfTri(sampler2D A, sampler2D N, sampler2D R, vec3 p, vec3 dpx, vec3 dpy, vec3 w, out vec3 dn) {
  vec4 o = vec4(0.0); dn = vec3(0.0); float ws = 0.0;
  if (w.x > 0.03) {
    vec2 uv = vec2(p.z, -p.y); vec2 gx = vec2(dpx.z, -dpx.y); vec2 gy = vec2(dpy.z, -dpy.y);
    vec2 t = sfNrm(textureGrad(N, uv, gx, gy));
    o += vec4(textureGrad(A, uv, gx, gy).rgb, textureGrad(R, uv, gx, gy).r) * w.x;
    dn += vec3(0.0, t.y, t.x) * w.x; ws += w.x;
  }
  if (w.y > 0.03) {
    vec2 uv = p.xz; vec2 gx = dpx.xz; vec2 gy = dpy.xz;
    vec2 t = sfNrm(textureGrad(N, uv, gx, gy));
    o += vec4(textureGrad(A, uv, gx, gy).rgb, textureGrad(R, uv, gx, gy).r) * w.y;
    dn += vec3(t.x, 0.0, -t.y) * w.y; ws += w.y;
  }
  if (w.z > 0.03) {
    vec2 uv = vec2(p.x, -p.y); vec2 gx = vec2(dpx.x, -dpx.y); vec2 gy = vec2(dpy.x, -dpy.y);
    vec2 t = sfNrm(textureGrad(N, uv, gx, gy));
    o += vec4(textureGrad(A, uv, gx, gy).rgb, textureGrad(R, uv, gx, gy).r) * w.z;
    dn += vec3(t.x, t.y, 0.0) * w.z; ws += w.z;
  }
  ws = max(ws, 1e-4);
  dn /= ws;
  return o / ws;
}

// Triplanar of a single colour map (inner ice layer, emissive cracks).
vec3 sfTriA(sampler2D A, vec3 p, vec3 dpx, vec3 dpy, vec3 w) {
  vec3 o = vec3(0.0); float ws = 0.0;
  if (w.x > 0.03) { o += textureGrad(A, vec2(p.z, -p.y), vec2(dpx.z, -dpx.y), vec2(dpy.z, -dpy.y)).rgb * w.x; ws += w.x; }
  if (w.y > 0.03) { o += textureGrad(A, p.xz, dpx.xz, dpy.xz).rgb * w.y; ws += w.y; }
  if (w.z > 0.03) { o += textureGrad(A, vec2(p.x, -p.y), vec2(dpx.x, -dpx.y), vec2(dpy.x, -dpy.y)).rgb * w.z; ws += w.z; }
  return o / max(ws, 1e-4);
}
`;

/** World-space shading normal = geometric normal + accumulated offset `sfDn` (set in fragColor). */
const NORMAL_FROM_WORLD = /* glsl */ `
{
  vec3 sfNW = sfSafeN(sfGN + sfDn);
  normal = normalize((viewMatrix * vec4(sfNW, 0.0)).xyz);
}`;

/** Light arriving at the surface (diffuse irradiance / albedo), for layers lit "by hand". */
const LIGHT_LEVEL = /* glsl */ `
  vec3 sfIrr = (reflectedLight.directDiffuse + reflectedLight.indirectDiffuse) / max(diffuseColor.rgb, vec3(0.02));
  float sfLight = clamp(sfLum(sfIrr), 0.0, 4.0);
`;

// ------------------------------------------------------------------ terrain (snow + rock)
export interface TerrainOptions {
  name: string;
  color: Color;
  roughness: number;
  envMapIntensity: number;
  /** 0 = pure snow, 1 = rock on steep faces (see rockLo / rockHi). */
  rockAmt: number;
  /** Rock is full below this normal.y and gone above rockHi. */
  rockLo: number;
  rockHi: number;
  snowShadow: IUniform<Color>;
  sparkle: IUniform<number>;
}

const TERRAIN_COLOR = /* glsl */ `
vec3 sfGN = sfSafeN(vLookNormalW) * (gl_FrontFacing ? 1.0 : -1.0);
vec3 sfP = vLookWorld;
float sfDist = length(vViewPosition);
vec3 sfDn = vec3(0.0);
float sfRgh = 0.5;
float sfRock = 0.0;
float sfIce = 0.0;
vec3 sfPdx = dFdx(sfP), sfPdy = dFdy(sfP);
{
  vec2 g = sfP.xz;
  vec2 gdx = sfPdx.xz, gdy = sfPdy.xz;
  // two rotated layers; large soft patches (~50 m) decide which one shows, far away the big one
  #ifdef SURF_LOW
  // Low: the near layer, the big one far away (no noise patches); both only in a short band
  float m = smoothstep(70.0, 110.0, sfDist);
  #else
  float m = smoothstep(0.34, 0.66, lkNoise(vec3(g * 0.021, 0.5)));
  m = max(m, smoothstep(35.0, 160.0, sfDist));
  #endif
  vec3 dnA = vec3(0.0), dnB = vec3(0.0), aA = vec3(0.0), aB = vec3(0.0);
  float rA = 0.5, rB = 0.5;
  if (m < 0.995) aA = sfGround(tSnowA, tSnowN, tSnowR, g, 0.42, uSnowScale, vec2(0.0), gdx, gdy, dnA, rA);
  if (m > 0.005) aB = sfGround(tSnowA, tSnowN, tSnowR, g, 2.31, uSnowScale * 0.41, vec2(0.37, 0.71), gdx, gdy, dnB, rB);
  vec3 alb = mix(aA, aB, m);
  vec3 dn = mix(dnA, dnB, m);
  float r = mix(rA, rB, m);
  vec3 w = sfTriW(sfGN, 4.0);
  #ifdef SURF_HIGH
  // steep snow (berm faces, drifts, caps): side projections so nothing stretches
  if (w.y < 0.96) {
    vec3 ps = sfP * uSnowScale;
    vec3 dnS;
    float side = 1.0 - w.y;
    vec4 t = sfTri(tSnowA, tSnowN, tSnowR, ps, sfPdx * uSnowScale, sfPdy * uSnowScale, vec3(w.x, 0.0, w.z) / max(w.x + w.z, 1e-4), dnS);
    alb = mix(alb, t.rgb, side); dn = mix(dn, dnS, side); r = mix(r, t.a, side);
  }
  #endif
  vec3 det = mix(vec3(1.0), alb / uSnowMean, uSnowDetail);
  // big soft brightness drifts + a cool tint in the darker ones (never looks tiled)
  float mac = lkFbm(vec3(g * 0.0065, 2.0));
  #ifdef SURF_LOW
  float mac2 = 0.5;
  #else
  float mac2 = lkNoise(vec3(g * 0.047, 5.0));
  #endif
  det *= (0.9 + 0.17 * mac) * (0.965 + 0.06 * mac2);
  det *= mix(vec3(0.93, 0.955, 1.03), vec3(1.0), smoothstep(0.3, 0.7, mac));
  #ifndef SURF_LOW
  // the ripples' troughs (darker texels of the snow map) hold a little cold blue: depth in the flat floor
  float cav = saturate((1.0 - sfLum(alb / uSnowMean)) * 3.2) * (1.0 - smoothstep(40.0, 140.0, sfDist));
  det *= mix(vec3(1.0), vec3(0.84, 0.9, 1.0), cav * uCavity);
  #endif
  diffuseColor.rgb *= det;
  sfDn = dn * uSnowNrm * (1.0 - 0.6 * smoothstep(60.0, 220.0, sfDist));
  sfRgh = r;

  // rock on steep faces (uniform-gated: pure snow materials skip it)
  if (uRockAmt > 0.0) {
    float edge = (lkNoise(sfP * 0.31) - 0.5) * 0.2;
    sfRock = uRockAmt * smoothstep(uRockHi, uRockLo, sfGN.y + edge);
    if (sfRock > 0.004) {
      vec3 dnR;
      vec3 wR = sfTriW(sfGN, 3.0);
      // painted rock masses, not masonry: sampled from blurred mips (soft shapes, no mortar lines)
      vec4 rk = sfTri(tRockA, tRockN, tRockR, sfP * uRockScale, sfPdx * uRockScale * mix(2.4, uRockBlur, smoothstep(30.0, 120.0, sfDist)), sfPdy * uRockScale * mix(2.4, uRockBlur, smoothstep(30.0, 120.0, sfDist)), wR, dnR);
      #ifdef SURF_HIGH
      {
        // a second, smaller and offset copy in big soft patches: long cliffs never show rows of tiles
        float rm = smoothstep(0.38, 0.62, lkNoise(sfP * 0.035 + 11.0));
        if (rm > 0.01) {
          float s2 = uRockScale * 1.83;
          vec3 dnR2;
          // second copy: rotated about Y and offset, so the ledge rows of the first never line up with it
          vec3 sfPr = vec3(sfP.x * 0.8 - sfP.z * 0.6, sfP.y * 1.13 + sfP.x * 0.21, sfP.x * 0.6 + sfP.z * 0.8);
          vec4 rk2 = sfTri(tRockA, tRockN, tRockR, sfPr * s2 + vec3(0.31, 0.57, 0.43), sfPdx * s2 * mix(2.4, uRockBlur, smoothstep(30.0, 120.0, sfDist)), sfPdy * s2 * mix(2.4, uRockBlur, smoothstep(30.0, 120.0, sfDist)), wR, dnR2);
          rk = mix(rk, rk2, rm); dnR = mix(dnR, dnR2, rm);
        }
      }
      #endif
      vec3 tint = uRockTint;
      #ifdef SF_VCOLOR
        tint *= mix(vec3(1.0), vColor.rgb, 0.22);
      #endif
      // flatten the texture toward its mean (soft painted planes), then big warm/cool masses on top
      vec3 rkA = mix(vec3(sfLum(rk.rgb)) * vec3(0.98, 1.0, 1.04), rk.rgb, 0.6);
      rkA = mix(vec3(0.42, 0.44, 0.48), rkA, uRockContrast);
      float rmac = lkFbm(sfP * 0.018 + 3.0);
      vec3 rockCol = rkA * tint * (0.78 + 0.4 * rmac) * mix(vec3(0.94, 0.97, 1.06), vec3(1.05, 1.0, 0.95), smoothstep(0.35, 0.65, lkNoise(sfP * 0.03 + 8.0)));
      diffuseColor.rgb = mix(diffuseColor.rgb, rockCol, sfRock);
      sfDn = mix(sfDn, dnR * uRockNrm, sfRock);
      sfRgh = mix(sfRgh, rk.a, sfRock);
    }
  }
}
`;

/**
 * The race road (SF_ROAD: road uv = lateral / 4, s / 4): faint old belly grooves along the five racing
 * lines, coming and going, and sparse ice patches (a few with a fish frozen inside). Visual only.
 */
const TERRAIN_ROAD = /* glsl */ `
#ifdef SF_ROAD
{
  float lat = vRoadUv.x * 4.0;
  float rs = vRoadUv.y * 4.0;
  float near = 1.0 - smoothstep(28.0, 85.0, sfDist);
  if (near > 0.0 && abs(lat) < uRoadHalf + 0.2) {
    // old grooves: one wandering line per lane, in long broken runs
    float trough = 0.0, ridge = 0.0;
    for (int i = 0; i < 5; i++) {
      float fi = float(i);
      float c = (fi - 2.0) * uLaneW + 0.34 * sin(rs * 0.041 + fi * 1.7) + 0.16 * sin(rs * 0.113 + fi * 4.1);
      float d = abs(lat - c);
      float on = smoothstep(0.38, 0.62, lkNoise(vec3(rs * 0.03, fi * 3.1, 1.0))) * (0.55 + 0.45 * lkNoise(vec3(rs * 0.21, fi, 4.0)));
      trough = max(trough, (1.0 - smoothstep(0.05, 0.3, d)) * on);
      ridge = max(ridge, smoothstep(0.24, 0.32, d) * (1.0 - smoothstep(0.32, 0.46, d)) * on);
    }
    diffuseColor.rgb *= mix(vec3(1.0), vec3(0.8, 0.87, 0.98), trough * 0.75 * near);
    diffuseColor.rgb *= 1.0 + ridge * 0.035 * near;
    sfDn *= 1.0 - trough * 0.6;

    // ice patches: one chance per 26 m cell, an oval with a soft frosted edge
    float cellS = floor(rs / 26.0);
    vec3 rnd = lkHash33(vec3(cellS, 9.1, 2.7));
    if (rnd.x < 0.42) {
      vec2 c = vec2((rnd.y - 0.5) * 2.0 * (uRoadHalf - 1.6), (cellS + 0.25 + rnd.z * 0.5) * 26.0);
      vec2 q = vec2(lat, rs) - c;
      float ang = rnd.z * 6.28;
      q = sfRot(ang * 0.25) * q;
      vec2 rad = vec2(1.1 + rnd.y * 0.9, 2.0 + rnd.x * 3.0);
      float e = length(q / rad) + (lkNoise(vec3(q * 1.7, 3.0)) - 0.5) * 0.35;
      float ice = (1.0 - smoothstep(0.82, 1.0, e)) * near;
      if (ice > 0.0) {
        vec3 iceCol = vec3(0.6, 0.78, 0.92) * (0.92 + 0.12 * lkNoise(vec3(q * 2.3, 5.0)));
        // a fish frozen in about one patch in three: a dark soft shape a little under the surface
        if (fract(rnd.y * 31.7) < 0.36) {
          vec2 fp = sfRot(rnd.x * 6.28) * (q - vec2(0.15, 0.1)) / 0.55;
          float body = 1.0 - smoothstep(0.8, 1.15, length(fp / vec2(0.62, 0.22)));
          float tx = fp.x - 0.5;
          float tail = smoothstep(-0.02, 0.06, tx) * (1.0 - smoothstep(0.28, 0.4, tx)) * (1.0 - smoothstep(tx * 0.6, tx * 0.6 + 0.1, abs(fp.y)));
          float fish = max(body, tail);
          iceCol = mix(iceCol, vec3(0.32, 0.4, 0.5) + vec3(0.2, 0.1, 0.0) * body * smoothstep(0.1, -0.3, fp.y), fish * 0.75);
        }
        // trapped bubbles near the rim
        vec2 bq = q * 5.0;
        vec3 br = lkHash33(vec3(floor(bq), 4.0));
        float bub = smoothstep(0.12, 0.05, length(fract(bq) - 0.5 - (br.xy - 0.5) * 0.5)) * step(br.z, 0.18) * smoothstep(0.4, 0.8, e);
        iceCol += bub * 0.25;
        diffuseColor.rgb = mix(diffuseColor.rgb, iceCol, ice * 0.85);
        sfDn *= 1.0 - ice * 0.85;
        sfIce = ice;
      }
    }
  }
}
#endif
`;

const TERRAIN_ROUGH = /* glsl */ `
roughnessFactor = clamp(roughnessFactor * mix(0.78, 1.12, sfRgh), 0.08, 1.0);
roughnessFactor = mix(roughnessFactor, 0.14, sfIce);
`;

const TERRAIN_FINAL = /* glsl */ `
{
  // shadowed snow drifts blue-violet; sunlit snow stays warm white
  float alb = max(sfLum(diffuseColor.rgb), 0.05);
  float lit = saturate(sfLum(outgoingLight) / alb);
  vec3 tinted = outgoingLight * mix(mix(vec3(1.0), uSnowShadow * 1.05, 0.65), vec3(1.0), smoothstep(0.3, 1.1, lit));
  // rock in shade turns a soft cool grey (not violet): the key art cliffs
  vec3 rockShade = mix(outgoingLight, vec3(sfLum(outgoingLight)) * vec3(0.95, 0.99, 1.06), 0.72 * (1.0 - smoothstep(0.2, 0.9, lit)));
  outgoingLight = mix(tinted, rockShade, sfRock);

  // glitter: tiny mirror facets in world-space cells; one lights up when it reflects the sun
  // into the camera, so the sparkle moves as the camera moves
  #ifndef SURF_LOW
  if (uSparkle > 0.0 && sfDist < 46.0) {
    vec3 Vv = normalize(vViewPosition);
    #if NUM_DIR_LIGHTS > 0
      vec3 Lv = directionalLights[0].direction;
    #else
      vec3 Lv = normalize((viewMatrix * vec4(0.4, 0.8, -0.3, 0.0)).xyz);
    #endif
    vec3 Hw = normalize((vec4(normalize(Lv + Vv), 0.0) * viewMatrix).xyz);
    vec3 nW = sfSafeN(sfGN + sfDn);
    float foot = length(sfPdx) + length(sfPdy);
    float spark = 0.0;
    #ifdef SURF_HIGH
      const int LAYERS = 2;
    #else
      const int LAYERS = 1;
    #endif
    for (int i = 0; i < LAYERS; i++) {
      float sc = i == 0 ? 11.0 : 27.0;
      vec3 q = sfP * sc + float(i) * 17.31;
      vec3 cell = floor(q);
      vec3 rnd = lkHash33(cell);
      vec3 f = fract(q) - (0.25 + 0.5 * rnd);
      // keep each glint at least ~1 px wide, dimmer when it had to grow (no shimmer far away)
      float rad = max(0.085, foot * sc * 0.6);
      float dotm = smoothstep(rad, rad * 0.25, length(f)) * min(1.0, (0.085 / rad) * (0.085 / rad) * 2.5);
      vec3 fn = sfSafeN(nW + (lkHash33(cell + 5.17) - 0.5) * 1.25);
      float mirror = pow(saturate(dot(fn, Hw)), 220.0);
      float tw = smoothstep(0.86, 1.0, fract(rnd.y * 13.0 + dot(cameraPosition, vec3(0.31, 0.17, 0.27)) * 0.7 + uLookTime * 0.25 * rnd.z));
      spark += step(0.5, rnd.x) * dotm * (mirror * 9.0 * lit + tw * 0.9 * (0.35 + 0.65 * lit));
    }
    spark *= (1.0 - smoothstep(20.0, 46.0, sfDist)) * uSparkle * (1.0 - sfRock);
    outgoingLight += vec3(1.0, 0.975, 0.93) * spark;
  }
  #endif
}`;

/** The road's shared look values (Track sets the lane width and half width of the race being drawn). */
export const ROAD_LOOK = {
  cavity: { value: 1 } as IUniform<number>,
  laneW: { value: 1.7 } as IUniform<number>,
  half: { value: 5.1 } as IUniform<number>,
};

export function makeTerrain(o: TerrainOptions): MeshStandardMaterial {
  const m = new MeshStandardMaterial({ name: o.name, color: o.color, roughness: o.roughness, metalness: 0, envMapIntensity: o.envMapIntensity });
  const patch: Patch = {
    key: 'terrain',
    worldNormal: true,
    onCompile,
    defines,
    uniforms: {
      tSnowA: surfTex('snow', 'albedo'), tSnowN: surfTex('snow', 'normal'), tSnowR: surfTex('snow', 'rough'),
      tRockA: surfTex('rock-cliff', 'albedo'), tRockN: surfTex('rock-cliff', 'normal'), tRockR: surfTex('rock-cliff', 'rough'),
      uSnowShadow: o.snowShadow,
      uSparkle: o.sparkle,
      /** 1 / tile size in metres. */
      uSnowScale: { value: 1 / 11 },
      /** Linear mean of the snow albedo map (the map adds detail, the material keeps its colour). */
      uSnowMean: { value: new Vector3(0.791, 0.84, 0.915) },
      uSnowDetail: { value: 0.55 },
      uSnowNrm: { value: 0.17 },
      uRockAmt: { value: o.rockAmt },
      uRockLo: { value: o.rockLo },
      uRockHi: { value: o.rockHi },
      uRockScale: { value: 1 / 36 },
      uRockTint: { value: new Color('#fff4ea').multiplyScalar(1.5) },
      uRockNrm: { value: 0.3 },
      /** Mip blur of the rock texture (gradient scale): higher = softer, painted masses. */
      uRockBlur: { value: 5.5 },
      /** Rock texture contrast around a neutral grey (1 = as painted). */
      uRockContrast: { value: 0.6 },
      uCavity: ROAD_LOOK.cavity,
      uLaneW: ROAD_LOOK.laneW,
      uRoadHalf: ROAD_LOOK.half,
    },
    vertHead: '#ifdef SF_ROAD\nvarying vec2 vRoadUv;\n#endif',
    vertMain: '#ifdef SF_ROAD\nvRoadUv = uv;\n#endif',
    fragHead: SURF_GLSL + '#ifdef SF_ROAD\nvarying vec2 vRoadUv;\n#endif\n',
    fragColor: TERRAIN_COLOR + TERRAIN_ROAD,
    fragRoughness: TERRAIN_ROUGH,
    fragNormal: NORMAL_FROM_WORLD,
    fragFinal: TERRAIN_FINAL,
  };
  applyPatch(m, patch);
  return m;
}

// ------------------------------------------------------------------ river / lake ice
const RIVER_HEAD = SURF_GLSL + /* glsl */ `
// One school of fish shadows drifting under the ice (p in metres, seen with parallax).
float sfFish(vec2 p, float t, float seed, float blur) {
  vec2 q = sfRot(seed * 1.9 + 0.6) * p;
  q.x += t * (0.45 + 0.2 * fract(seed * 7.3));
  vec2 cs = vec2(6.5, 3.8);
  vec2 cell = floor(q / cs);
  vec3 rnd = lkHash33(vec3(cell, seed * 13.0));
  if (rnd.x > 0.45) return 0.0;
  vec2 lp = (fract(q / cs) - 0.5) * cs - (rnd.yz - 0.5) * (cs - vec2(2.4, 1.3));
  lp /= 0.7 + rnd.y * 0.6;
  // swims toward -x: head at -x, tail at +x, the body flexes
  lp.y += sin(lp.x * 3.0 + t * 5.0 + rnd.z * 6.28) * 0.07 * (lp.x + 0.55);
  float body = 1.0 - smoothstep(1.0 - blur, 1.0 + blur, length(lp / vec2(0.56, 0.19)));
  float tx = lp.x - 0.46;
  float tail = smoothstep(-0.02, 0.06, tx) * (1.0 - smoothstep(0.3, 0.36 + blur, tx))
             * (1.0 - smoothstep(tx * 0.62, tx * 0.62 + 0.06 + blur * 0.2, abs(lp.y)));
  return max(body, tail);
}
// Small bubbles frozen in the ice, in clusters.
float sfBubbles(vec2 p, float t) {
  float cl = smoothstep(0.52, 0.78, lkNoise(vec3(p * 0.23, 7.0)));
  if (cl <= 0.0) return 0.0;
  vec2 q = p * 3.2 + vec2(t * 0.03, t * 0.05);
  vec2 c = floor(q);
  vec3 r = lkHash33(vec3(c, 3.0));
  vec2 f = fract(q) - 0.5 - (r.xy - 0.5) * 0.5;
  float rad = 0.05 + r.z * 0.11;
  float d = length(f);
  float disc = smoothstep(rad, rad - 0.025, d);
  float rim = 0.3 + 0.7 * smoothstep(rad * 0.35, rad, d);
  float hl = smoothstep(rad * 0.45, 0.0, length(f + vec2(rad * 0.35, -rad * 0.35))) * 0.8;
  return (disc * rim + hl * disc) * step(r.z, 0.6) * cl;
}
`;

const RIVER_COLOR = /* glsl */ `
vec3 sfGN = sfSafeN(vLookNormalW) * (gl_FrontFacing ? 1.0 : -1.0);
vec3 sfP = vLookWorld;
vec3 sfDn = vec3(0.0);
float sfRgh = 0.5;
float sfFrost = 0.0;
{
  vec2 g = sfP.xz;
  vec2 gdx = dFdx(g), gdy = dFdy(g);
  vec3 dnA, dnB = vec3(0.0); float rA, rB = 0.5;
  vec3 aA = sfGround(tIceA, tIceN, tIceR, g, 0.6, uIceScale, vec2(0.0), gdx, gdy, dnA, rA);
  vec3 alb = aA; vec3 dn = dnA; float r = rA;
  #ifdef SURF_HIGH
    float m = smoothstep(0.3, 0.7, lkNoise(vec3(g * 0.03, 1.0)));
    vec3 aB = sfGround(tIceA, tIceN, tIceR, g, 2.4, uIceScale * 0.47, vec2(0.21, 0.53), gdx, gdy, dnB, rB);
    alb = mix(aA, aB, m); dn = mix(dnA, dnB, m); r = mix(rA, rB, m);
  #endif
  sfFrost = smoothstep(0.16, 0.5, sfLum(alb));
  diffuseColor.rgb *= alb * uIceTint;
  sfDn = dn * uIceNrm;
  sfRgh = r;
}
`;

const RIVER_FINAL = /* glsl */ `
{
  ${LIGHT_LEVEL}
  vec3 Vv = normalize(vViewPosition);
  float ndv = saturate(dot(normal, Vv));
  vec3 dirW = normalize(vLookWorld - cameraPosition);
  float cosV = max(-dirW.y, 0.12);
  // refraction bends the view ray toward the vertical; deeper layers shift more (parallax)
  vec2 par = dirW.xz / cosV * 0.72;
  vec2 g = vLookWorld.xz;
  float t = uLookTime;
  float dist = length(vViewPosition);

  // deep water: lighter looking straight down, darker at grazing angles
  vec3 deep = mix(uDeep, uShallow, pow(cosV, 0.6));
  // caustic light on the bed, 2.4 m down
  vec2 pc = (g + par * 2.4) * 0.42;
  float c1 = lkNoise(vec3(pc + vec2(t * 0.11, t * 0.07), t * 0.05));
  float c2 = lkNoise(vec3(pc * 1.6 - vec2(t * 0.09, -t * 0.05), 3.0 + t * 0.04));
  deep += uShallow * pow(max(1.0 - abs(c1 - c2) * 2.2, 0.0), 5.0) * 0.5;
  // fish shadows: one school 1.3 m down (+ a fainter, deeper one on High)
  float fish = sfFish(g + par * 1.3, t, 0.0, 0.12);
  #ifdef SURF_HIGH
    fish = max(fish, sfFish(g + par * 2.1, t * 0.8, 2.1, 0.25) * 0.65);
  #endif
  deep *= 1.0 - fish * uFishAmt;
  // bubbles 0.3 m down
  #ifdef SURF_LOW
  float bub = 0.0;
  #else
  float bub = sfBubbles(g + par * 0.3, t) * uBubbleAmt * (1.0 - smoothstep(18.0, 34.0, dist));
  #endif
  vec3 under = deep * sfLight * uUnderGain + vec3(0.85, 0.97, 1.0) * bub * (0.3 + sfLight * 0.5);

  vec3 spec = reflectedLight.directSpecular + reflectedLight.indirectSpecular;
  vec3 diff = outgoingLight - spec - totalEmissiveRadiance;
  // clear ice shows the depth; frost and cracks from the texture stay on top
  vec3 col = mix(under, diff, mix(uClear, 1.0, sfFrost));

  // reflections: planar on High (seals, walls, sky), the environment map otherwise
  vec3 refl = reflectedLight.indirectSpecular;
  #ifdef SURF_HIGH
  if (uReflOn > 0.5) {
    vec4 rc = uReflMat * vec4(vLookWorld, 1.0);
    vec2 ruv = rc.xy / max(rc.w, 1e-4) + sfDn.xz * 0.035;
    vec3 pr = texture2D(uReflTex, clamp(ruv, vec2(0.001), vec2(0.999))).rgb;
    float F = 0.04 + 0.96 * pow(1.0 - ndv, 5.0);
    refl = pr * mix(0.22, 1.0, F) * uReflGain;
  }
  #endif
  refl *= mix(1.0, 0.45, sfFrost);
  outgoingLight = col + reflectedLight.directSpecular + refl + totalEmissiveRadiance;
}`;

export function makeRiverIce(name = 'look/river-ice'): MeshStandardMaterial {
  const m = new MeshStandardMaterial({ name, color: new Color('#ffffff'), roughness: 0.12, metalness: 0, envMapIntensity: 1.25 });
  applyPatch(m, {
    key: 'river-ice',
    worldNormal: true,
    onCompile,
    defines,
    beforeRender: reflectBeforeRender as Material['onBeforeRender'],
    uniforms: {
      tIceA: surfTex('river-ice', 'albedo'), tIceN: surfTex('river-ice', 'normal'), tIceR: surfTex('river-ice', 'rough'),
      uReflTex: REFL.tex, uReflMat: REFL.matrix, uReflOn: REFL.on,
      uIceScale: { value: 1 / 12 },
      uIceTint: { value: new Color('#d8fbff') },
      uIceNrm: { value: 0.45 },
      uDeep: { value: new Color('#04384f') },
      uShallow: { value: new Color('#1fa9b8') },
      uUnderGain: { value: 0.9 },
      uFishAmt: { value: 0.62 },
      uBubbleAmt: { value: 1.0 },
      uClear: { value: 0.15 },
      uReflGain: { value: 0.95 },
    },
    fragHead: RIVER_HEAD,
    fragColor: RIVER_COLOR,
    fragRoughness: 'roughnessFactor = clamp(mix(0.05, 0.42, sfRgh * sfFrost), 0.04, 1.0);',
    fragNormal: NORMAL_FROM_WORLD,
    fragFinal: RIVER_FINAL,
  });
  return m;
}

// ------------------------------------------------------------------ canyon ice walls
const CANYON_COLOR = /* glsl */ `
vec3 sfGN = sfSafeN(vLookNormalW) * (gl_FrontFacing ? 1.0 : -1.0);
vec3 sfDn = vec3(0.0);
float sfRgh = 0.5;
vec3 sfCrack = vec3(0.0);
vec3 sfInner = vec3(0.0);
{
  vec3 ps = vLookWorld * uIceScale;
  vec3 dpx = dFdx(ps), dpy = dFdy(ps);
  vec3 w = sfTriW(sfGN, 4.0);
  vec3 dn;
  vec4 ca = sfTri(tCanA, tCanN, tCanR, ps, dpx, dpy, w, dn);
  sfCrack = sfTriA(tCanE, ps, dpx, dpy, w);
  #ifdef SURF_HIGH
  {
    // a deeper, offset copy of the ice seen through the surface: thickness and depth
    vec3 V = normalize(vLookWorld - cameraPosition);
    vec3 pin = (ps + V * uInnerDepth) * 0.71 + vec3(0.37, 0.11, 0.53);
    sfInner = sfTriA(tCanA, pin, dpx * 0.71, dpy * 0.71, w);
  }
  #else
    sfInner = ca.rgb * 0.8;
  #endif
  diffuseColor.rgb *= mix(vec3(1.0), ca.rgb / uCanMean, uCanDetail) * uIceTint;
  sfDn = dn * uIceNrm;
  sfRgh = ca.a;
}
`;

const CANYON_FINAL = /* glsl */ `
{
  ${LIGHT_LEVEL}
  vec3 Vv = normalize(vViewPosition);
  float ndv = saturate(dot(normal, Vv));
  float fres = pow(1.0 - ndv, 3.0);
  // translucency: light scattered inside the ice, strongest looking straight in
  vec3 inner = sfInner * uDeepTint * (0.35 + 0.65 * sfLight);
  outgoingLight = mix(outgoingLight, outgoingLight * 0.72 + inner, uSSS * pow(ndv, 0.7));
  // milky fresnel rim
  outgoingLight += uRimCol * fres * uRimAmt * (0.45 + 0.55 * sfLight);
}`;

const CRACK_EMISSIVE = /* glsl */ `
{
  // only the teal cracks glow: slow, gentle pulse travelling through the ice
  float ph = dot(vLookWorld, vec3(0.071, 0.113, 0.053));
  float pulse = 0.5 + 0.5 * sin(uLookTime * 0.85 - ph);
  pulse = mix(1.0, 0.62 + 0.55 * pulse * pulse, uCrackPulse);
  // thin cores only: the soft halo of the crack map is cut away
  float ck = max(sfCrack.r, max(sfCrack.g, sfCrack.b));
  totalEmissiveRadiance += sfCrack * smoothstep(0.38, 0.9, ck) * uCrackCol * uCrackGain * pulse;
}`;

export function makeCanyonIce(name = 'look/canyon-ice'): MeshStandardMaterial {
  // carved canyon ice: fluted columns, strata, glowing pockets with bubbles, crack web (surfaces/walls.ts)
  return makeIceWall('canyon', { defines, onCompile, head: SURF_GLSL, name });
}

/** Glacier ice walls, tunnel shell, iceDeep props: pale luminous columns, cyan core in the recesses. */
export function makeGlacierIce(name = 'look/glacier'): MeshStandardMaterial {
  return makeIceWall('glacier', { defines, onCompile, head: SURF_GLSL, name });
}

export { wallUniforms } from './walls';
export type { WallKind } from './walls';

// ------------------------------------------------------------------ glacier detail (added to MAT.glacier)
/** Extra patch parts that give MAT.glacier the ice-wall texture (toned down) and faint pulsing cracks. */
export function glacierDetail(): Pick<Patch, 'worldNormal' | 'onCompile' | 'defines' | 'uniforms' | 'fragHead' | 'fragColor' | 'fragNormal' | 'fragEmissive'> {
  return {
    worldNormal: true,
    onCompile,
    defines,
    uniforms: {
      tCanA: surfTex('canyon-ice', 'albedo'), tCanN: surfTex('canyon-ice', 'normal'), tCanR: surfTex('canyon-ice', 'rough'),
      tCanE: surfTex('canyon-ice', 'emissive'),
      uIceScale: { value: 1 / 9 },
      uGlDetail: { value: 0.55 },
      uIceNrm: { value: 0.7 },
      uCrackCol: { value: new Color('#bff6ff') },
      uCrackGain: { value: 1.5 },
      uCrackPulse: { value: 1.0 },
    },
    fragHead: SURF_GLSL,
    fragColor: /* glsl */ `
    vec3 sfGN = sfSafeN(vLookNormalW) * (gl_FrontFacing ? 1.0 : -1.0);
    vec3 sfDn = vec3(0.0);
    vec3 sfCrack = vec3(0.0);
    {
      vec3 ps = vLookWorld * uIceScale;
      vec3 dpx = dFdx(ps), dpy = dFdy(ps);
      vec3 w = sfTriW(sfGN, 4.0);
      vec3 dn;
      vec4 ca = sfTri(tCanA, tCanN, tCanR, ps, dpx, dpy, w, dn);
      sfCrack = sfTriA(tCanE, ps, dpx, dpy, w);
      float l = clamp(sfLum(ca.rgb) / 0.31, 0.45, 1.7);
      diffuseColor.rgb *= mix(1.0, l, uGlDetail);
      sfDn = dn * uIceNrm;
    }`,
    fragNormal: NORMAL_FROM_WORLD,
    fragEmissive: CRACK_EMISSIVE,
  };
}

export { LOOK_TIME };
