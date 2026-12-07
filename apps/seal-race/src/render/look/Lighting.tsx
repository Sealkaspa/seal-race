/**
 * Lighting rig, one preset per track:
 *  - Glacier Run: warm golden sunrise (the title painting): low warm sun, cool
 *    lavender-blue sky fill, warm snow bounce, pale gold haze.
 *  - Ice Canyon: cold blue: pale cyan skylight shaft from
 *    above, deep teal fill, blue haze.
 *
 * Contents: one directional sun (soft real-time shadow on High through a
 * tight frustum that follows the player; blob shadows under seals do the rest),
 * a hemisphere fill, a procedural environment map (small PMREM of a painted sky,
 * no HDR download) for reflections on ice, gold and the seals' clearcoat, fog,
 * and the shared material clock.
 *
 * The rig owns the scene's lights: stray directional/hemisphere/ambient lights
 * from other layers are switched off while it is mounted, so the tuned balance
 * holds.
 */
import { useEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import {
  BackSide, Color, DirectionalLight, Fog, HemisphereLight, Light, Mesh, PCFSoftShadowMap, PMREMGenerator, Scene,
  ShaderChunk, ShaderMaterial, SphereGeometry, Vector3,
} from 'three';
import type { Texture, WebGLRenderer } from 'three';
import { SUN_DIR } from '../Backdrop';
import { frameShared } from '../shared';
import { spansOf } from '../trackPath';
import type { SectionKind } from '../../game/sim';
import { PLAYER_SEAT, getRunner } from '../../game/loop';
import { LOOK_SNOW_SHADOW, applyMaterialQuality, tickLook } from './materials';
import { profile, tierDpr, useLookQuality } from './quality';

export type LookTrack = 'glacier' | 'canyon';

/**
 * Colour-graded distance fog (graphics pass): the haze is a little warmer close by and turns cooler and bluer
 * with distance (aerial perspective), around each preset's own fog colour. Every lit material uses three's fog
 * chunk, so the grade is set once here, before any program compiles.
 */
ShaderChunk.fog_fragment = /* glsl */ `
#ifdef USE_FOG
  #ifdef FOG_EXP2
    float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
  #else
    float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );
  #endif
  vec3 lkFogC = fogColor * mix( vec3( 1.05, 1.0, 0.93 ), vec3( 0.9, 0.97, 1.1 ), smoothstep( 0.1, 0.85, fogFactor ) );
  gl_FragColor.rgb = mix( gl_FragColor.rgb, lkFogC, fogFactor );
#endif
`;

export interface LightPreset {
  sunDir: Vector3;
  sunColor: string;
  sunIntensity: number;
  hemiSky: string;
  hemiGround: string;
  hemiIntensity: number;
  fogColor: string;
  fogNear: number;
  fogFar: number;
  /** Painted sky for the environment map. */
  env: { zenith: string; horizon: string; ground: string; sun: string; sunSize: number; sunPower: number };
  envIntensity: number;
  /** Shadowed snow tint. */
  snowShadow: string;
  /** Post: exposure before tone mapping. */
  exposure: number;
  /** Post: bloom. */
  bloom: { threshold: number; smoothing: number; intensity: number; radius: number };
  /** Post: split tone (shadows / highlights), saturation, contrast. */
  grade: { shadows: string; highlights: string; amount: number; saturation: number; contrast: number };
  vignette: { offset: number; darkness: number };
  /**
   * Zones: lighting overrides blended in by section kind (or while the player
   * swims a dive branch). The strongest zone wins; blends are smooth.
   */
  zones?: LightZone[];
}

export interface LightZone {
  /** Name for debugging and for other look modules (lookZone.name). */
  name: string;
  /** Section kinds that trigger the zone (sim section kinds of the main track). */
  kinds: SectionKind[];
  /** Also active while the player is on a branch of this kind (Ice Canyon 'dive' = underwater). */
  route?: 'dive' | 'waterfall';
  /** Counts as "inside" (tunnels, caverns, underwater) for lookZone.inside. */
  inside: boolean;
  /** Metres of ramp before the entrance / before the exit. */
  rampIn?: number;
  rampOut?: number;
  sunScale: number;
  hemiSky: string;
  hemiGround: string;
  hemiIntensity: number;
  fogColor: string;
  fogNear: number;
  fogFar: number;
  exposure: number;
  snowShadow: string;
  /** Optional grade override (blended). */
  grade?: Partial<LightPreset['grade']>;
}

/**
 * Runtime look state other look modules read each frame.
 * `inside` 0..1: how far the player is inside a tunnel-like zone;
 * `weight` 0..1 and `name`: the active zone and its blend;
 * `exposure` and `grade`: the blended post values (PostFX reads them).
 */
export const lookZone = {
  inside: 0,
  weight: 0,
  name: '' as string,
  preset: null as LightPreset | null,
  exposure: 1,
  grade: { shadows: new Color(), highlights: new Color(), amount: 0, saturation: 1, contrast: 1 },
};

export const LIGHT_PRESETS: Record<LookTrack, LightPreset> = {
  glacier: {
    // same bearing as the painted sun, but higher: the low sunrise disc alone would leave flat snow unlit
    // graphics pass: golden hour. The sun sits lower (long shadows) and warmer; the snow's shade stays cool blue
    sunDir: new Vector3(SUN_DIR.x, 0.4, SUN_DIR.z).normalize(),
    sunColor: '#ffdcae',
    sunIntensity: 3.15,
    // cool-neutral sky fill (the old #c2d6ff pushed shaded snow toward lavender)
    hemiSky: '#c4d6f2',
    hemiGround: '#eee6e0',
    hemiIntensity: 0.95,
    // warm gold haze in the distance (graded cooler far away by the fog chunk)
    fogColor: '#ecdccb',
    fogNear: 110,
    fogFar: 980,
    env: { zenith: '#7fa7e0', horizon: '#f4ece4', ground: '#e6ebf6', sun: '#ffcf8c', sunSize: 0.9, sunPower: 6 },
    envIntensity: 0.5,
    // shaded snow: a soft cool grey-blue as in the main downhill (no violet: green sits between red and blue); golden hour: a bit bluer
    snowShadow: '#b9cbe4',
    exposure: 0.79,
    // golden hour: a little more bloom on the sunlit edges
    bloom: { threshold: 1.1, smoothing: 0.28, intensity: 1.0, radius: 0.78 },
    // white snow with cool blue shadows; warm gold in the highlights (golden hour)
    grade: { shadows: '#6a8cbc', highlights: '#ffdcb0', amount: 0.24, saturation: 1.12, contrast: 1.2 },
    vignette: { offset: 0.34, darkness: 0.5 },
    // the ice tunnel is deep teal, lit from the ice itself and the bright exit
    zones: [{
      name: 'tunnel', kinds: ['tunnel'], inside: true, sunScale: 0.12, hemiSky: '#8fd0e6', hemiGround: '#2c6f8e', hemiIntensity: 0.8,
      fogColor: '#2f8aae', fogNear: 14, fogFar: 140, exposure: 1.0, snowShadow: '#a9c6ee',
      grade: { shadows: '#1f6fae', highlights: '#d8fbff', amount: 0.22 },
    }, {
      // the BONUS vista (60-70 s): THE scenic moment: warmer sun, a gentle lift, a clear far view (the sky
      // dome's aurora and sun glow follow this zone's weight in fx/vista.tsx)
      name: 'bonus', kinds: ['bonus'], inside: false, rampIn: 30, rampOut: 30, sunScale: 1.2, hemiSky: '#cfe0ff', hemiGround: '#f0e6dc', hemiIntensity: 1.05,
      fogColor: '#e8dccd', fogNear: 260, fogFar: 1800, exposure: 0.86, snowShadow: '#b8c6e0',
      grade: { shadows: '#5d7fc0', highlights: '#ffdcae', amount: 0.26, saturation: 1.2, contrast: 1.16 },
    }],
  },
  canyon: {
    // the canyon overview: pale cyan skylight falling into a deep blue ice canyon; snow stays bright white
    sunDir: new Vector3(-0.32, 1, -0.28).normalize(),
    sunColor: '#e4f7ff',
    sunIntensity: 2.1,
    // lighter teal-cyan skylight: the old deep-blue ground fill turned the walls navy
    hemiSky: '#a8ecf4',
    hemiGround: '#46a8bc',
    hemiIntensity: 1.0,
    // the far walls dissolve into a cold blue haze (graphics pass: bluer and a little closer)
    fogColor: '#8cc2dc',
    fogNear: 30,
    fogFar: 290,
    env: { zenith: '#bdefff', horizon: '#5aa6cc', ground: '#1b5276', sun: '#e8fdff', sunSize: 0.7, sunPower: 10 },
    envIntensity: 0.7,
    // a touch less exposure (the snow was close to blown out) and a bluer shade so the snow keeps its form
    snowShadow: '#84a9cf',
    exposure: 0.75,
    bloom: { threshold: 1.0, smoothing: 0.2, intensity: 0.95, radius: 0.78 },
    // cool all the way through; whites lean cyan, shadows lean deep blue
    grade: { shadows: '#1b84c0', highlights: '#e8fcff', amount: 0.27, saturation: 1.18, contrast: 1.15 },
    vignette: { offset: 0.3, darkness: 0.52 },
    zones: [
      {
        // the underwater tube: under the lake, turquoise water light
        name: 'underwater', kinds: [], route: 'dive', inside: true, rampIn: 0, rampOut: 0,
        // greener lake water haze, bright from the rippled surface above (fx/diveSurface.tsx)
        sunScale: 0.4, hemiSky: '#8ff5d6', hemiGround: '#0d6e64', hemiIntensity: 1.3,
        fogColor: '#2fb59c', fogNear: 6, fogFar: 85, exposure: 1.08, snowShadow: '#62c8c0',
        grade: { shadows: '#0f7f70', highlights: '#d4fff0', amount: 0.32, saturation: 1.14 },
      },
      {
        // the finish cavern: the finish cavern, bright shafts through the roof, deep blue walls
        name: 'cavern', kinds: ['finish'], inside: true, rampIn: 12, rampOut: 0,
        sunScale: 0.85, hemiSky: '#c4f0ff', hemiGround: '#3a7fae', hemiIntensity: 1.1,
        fogColor: '#96cde0', fogNear: 30, fogFar: 240, exposure: 0.88, snowShadow: '#9ab8de',
        grade: { highlights: '#f2fdff', amount: 0.18 },
      },
      {
        // the ice CATHEDRAL (pillars): cool cyan air under the roof, shafts from the skylights and glowing columns
        name: 'cathedral', kinds: ['pillars'], inside: true, rampIn: 14, rampOut: 14,
        // toned down (too much light): lower exposure and fill, a deeper teal haze set further back
        sunScale: 0.55, hemiSky: '#8fdbe6', hemiGround: '#14586c', hemiIntensity: 0.85,
        fogColor: '#3f8fa4', fogNear: 30, fogFar: 260, exposure: 0.72, snowShadow: '#6f9fc0',
        grade: { shadows: '#0e6680', highlights: '#d8f6f8', amount: 0.22, saturation: 1.1, contrast: 1.12 },
      },
      {
        // the open frozen lake, more sky, low mist
        name: 'lake', kinds: ['lake', 'fish'], inside: false, rampIn: 14, rampOut: 14,
        sunScale: 1.1, hemiSky: '#a8e0f6', hemiGround: '#2a6f90', hemiIntensity: 1.0,
        fogColor: '#a4d4e2', fogNear: 45, fogFar: 380, exposure: 0.9, snowShadow: '#98b8da',
      },
      {
        // the waterfall bend, misty
        name: 'waterfall', kinds: ['waterfall'], route: 'waterfall', inside: false, rampIn: 10, rampOut: 10,
        sunScale: 0.95, hemiSky: '#aee4fb', hemiGround: '#33739a', hemiIntensity: 1.05,
        fogColor: '#b2dbe6', fogNear: 25, fogFar: 240, exposure: 0.92, snowShadow: '#9cbcdc',
      },
    ],
  },
};

/** Which preset fits a sim track id. */
export function lookTrackOf(trackId: string): LookTrack {
  return trackId.includes('canyon') ? 'canyon' : 'glacier';
}

/** Environment maps by preset, for one renderer (small: two presets). */
const envCache = Object.assign(new Map<LightPreset, Texture>(), { context: null as unknown });

/** A small painted-sky environment (PMREM), rebuilt only when the preset or size changes. */
function makeEnvironment(gl: WebGLRenderer, p: LightPreset): Texture {
  const s = new Scene();
  const mat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: {
      uZen: { value: new Color(p.env.zenith) }, uHor: { value: new Color(p.env.horizon) }, uGnd: { value: new Color(p.env.ground) },
      uSun: { value: new Color(p.env.sun) }, uDir: { value: p.sunDir.clone().normalize() },
      uSize: { value: p.env.sunSize }, uPow: { value: p.env.sunPower },
    },
    vertexShader: /* glsl */ `varying vec3 vDir; void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uZen, uHor, uGnd, uSun, uDir; uniform float uSize, uPow; varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        vec3 sky = mix(uHor, uZen, smoothstep(0.0, 0.7, d.y));
        vec3 col = d.y >= 0.0 ? sky : mix(uHor, uGnd, smoothstep(0.0, 0.3, -d.y));
        float s = max(dot(d, uDir), 0.0);
        col += uSun * (pow(s, 400.0) * 18.0 * uSize + pow(s, uPow) * 0.6);
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  s.add(new Mesh(new SphereGeometry(10, 48, 24), mat));
  const pm = new PMREMGenerator(gl);
  const rt = pm.fromScene(s, 0.02, 0.1, 100);
  pm.dispose();
  mat.dispose();
  return rt.texture;
}

export function Lighting({ track = 'glacier' }: { track?: LookTrack }) {
  const q = useLookQuality();
  const p = LIGHT_PRESETS[track];
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  const setDpr = useThree((s) => s.setDpr);

  const sun = useMemo(() => {
    const l = new DirectionalLight(p.sunColor, p.sunIntensity);
    l.userData.look = true;
    l.shadow.bias = -0.0004;
    l.shadow.normalBias = 0.03;
    l.shadow.radius = 4;
    const cam = l.shadow.camera;
    cam.left = -14; cam.right = 14; cam.top = 14; cam.bottom = -14; cam.near = 1; cam.far = 140;
    return l;
  }, [p]);
  // <primitive> objects are never disposed by R3F: free the sun's shadow map on unmount (race end, the
  // off-screen copy's unmount), or each race leaves its 1024² colour + depth targets behind
  useEffect(() => () => sun.dispose(), [sun]);
  const hemi = useMemo(() => {
    const h = new HemisphereLight(p.hemiSky, p.hemiGround, p.hemiIntensity);
    h.userData.look = true;
    return h;
  }, [p]);
  const fog = useMemo(() => new Fog(p.fogColor, p.fogNear, p.fogFar), [p]);

  // materials + DPR follow the quality tier
  useEffect(() => {
    // first argument: the High-look extras (sparkle, ice glow), on HIGH and ULTRA; transmission is ULTRA only
    applyMaterialQuality(q.surfaces === 'high', q.surfaces, q.reflections, q.transmission);
    // never below 1 from the tier: Medium only trims retina resolution; both tiers cap retina screens.
    // The runtime quality controller (governor.tsx) scales the post chain's buffers below this, not the canvas.
    setDpr(tierDpr(q));
  }, [q, setDpr]);

  // real-time sun shadow only on High (tight frustum around the player)
  useEffect(() => {
    const on = q.shadowMap > 0;
    gl.shadowMap.enabled = on;
    gl.shadowMap.type = PCFSoftShadowMap;
    sun.castShadow = on;
    if (on) {
      sun.shadow.mapSize.set(q.shadowMap, q.shadowMap);
      sun.shadow.map?.dispose();
      sun.shadow.map = null;
    }
    gl.shadowMap.needsUpdate = true;
    // every material must recompile to pick shadows up or drop them
    scene.traverse((o) => {
      const m = (o as Mesh).material;
      if (!m) return;
      for (const mm of Array.isArray(m) ? m : [m]) mm.needsUpdate = true;
    });
  }, [q.shadowMap, gl, sun, scene]);

  // environment map for reflections: made once per preset and kept (the PMREM pass links its shaders
  // synchronously; the lobby's off-screen race scene makes it, the race reuses it)
  useEffect(() => {
    // keyed by the GL context: the lobby's off-screen copy reaches the same renderer through a wrapper
    const ctx = gl.getContext();
    let env = envCache.get(p);
    if (!env || envCache.context !== ctx) {
      if (envCache.context !== ctx) { for (const t of envCache.values()) t.dispose(); envCache.clear(); envCache.context = ctx; }
      env = makeEnvironment(gl, p);
      envCache.set(p, env);
    }
    const prev = scene.environment;
    scene.environment = env;
    scene.environmentIntensity = p.envIntensity;
    LOOK_SNOW_SHADOW.value.set(p.snowShadow);
    return () => {
      if (scene.environment === env) scene.environment = prev;
    };
  }, [gl, scene, p]);

  const others = useRef<Light[]>([]);
  const frame = useRef(0);
  const tmp = useMemo(() => new Vector3(), []);
  const zones = useMemo(() => (p.zones ?? []).map((z) => ({
    z, w: 0,
    sky: new Color(z.hemiSky), ground: new Color(z.hemiGround), fog: new Color(z.fogColor), snow: new Color(z.snowShadow),
    gS: new Color(z.grade?.shadows ?? p.grade.shadows), gH: new Color(z.grade?.highlights ?? p.grade.highlights),
  })), [p]);
  const base = useMemo(() => ({
    hemiSky: new Color(p.hemiSky), hemiGround: new Color(p.hemiGround), fog: new Color(p.fogColor), snow: new Color(p.snowShadow),
    gS: new Color(p.grade.shadows), gH: new Color(p.grade.highlights),
  }), [p]);
  useFrame((_, dt) => {
    tickLook(dt);
    lookZone.preset = p;
    // zone weights: ramps at section edges, or the player's branch (underwater)
    const path = frameShared.path;
    const s = frameShared.s[PLAYER_SEAT]!;
    const runner = getRunner();
    const me = runner?.state.seals[PLAYER_SEAT];
    const routeKind = me && me.route > 0 ? runner!.config.track.branches?.find((b) => b.id === me.route)?.kind : undefined;
    const k = 1 - Math.exp(-dt * 4);
    let sum = 0, inside = 0, best = 0, bestName = '';
    for (const zz of zones) {
      const z = zz.z;
      let target = 0;
      // the underwater look follows the CAMERA through the surface (it switched with the sim's route, while the
      // camera trailing the seal was still under the lake: the canyon grade popped in under water at the exit)
      if (z.route === 'dive' && frameShared.diveCam >= 0) target = frameShared.diveCam;
      else if (z.route && routeKind === z.route) target = 1;
      else if (path && !(routeKind && zones.some((o) => o.z.route === routeKind))) {
        const rin = z.rampIn ?? 5, rout = z.rampOut ?? 10;
        for (const kind of z.kinds) {
          for (const sp of spansOf(path, kind)) {
            // ramps: from rampIn before the entrance to 4 m inside; full until rampOut before the exit
            const a = Math.min(1, Math.max(0, (s - sp.from + rin) / (rin + 4)));
            const b = rout > 0 ? Math.min(1, Math.max(0, (sp.to - s) / rout)) : s <= sp.to + 30 ? 1 : 0;
            target = Math.max(target, Math.min(a, b));
          }
        }
      }
      // diving: snap fast so the surface flash reads as a plunge
      zz.w += (target - zz.w) * (z.route === 'dive' ? 1 - Math.exp(-dt * 9) : k);
      sum += zz.w;
      if (z.inside) inside = Math.max(inside, zz.w);
      if (zz.w > best) { best = zz.w; bestName = z.name; }
    }
    lookZone.inside = inside;
    lookZone.weight = best;
    lookZone.name = best > 0.02 ? bestName : '';
    const norm = sum > 1 ? 1 / sum : 1;
    const w0 = Math.max(0, 1 - sum * norm);
    let sunK = w0, hemiI = p.hemiIntensity * w0, fogN = p.fogNear * w0, fogF = p.fogFar * w0, ex = p.exposure * w0;
    let gA = p.grade.amount * w0, gSat = p.grade.saturation * w0, gCon = p.grade.contrast * w0;
    hemi.color.copy(base.hemiSky).multiplyScalar(w0);
    hemi.groundColor.copy(base.hemiGround).multiplyScalar(w0);
    fog.color.copy(base.fog).multiplyScalar(w0);
    LOOK_SNOW_SHADOW.value.copy(base.snow).multiplyScalar(w0);
    const g = lookZone.grade;
    g.shadows.copy(base.gS).multiplyScalar(w0);
    g.highlights.copy(base.gH).multiplyScalar(w0);
    for (const zz of zones) {
      const w = zz.w * norm;
      if (w <= 0) continue;
      const z = zz.z;
      sunK += z.sunScale * w;
      hemiI += z.hemiIntensity * w;
      fogN += z.fogNear * w; fogF += z.fogFar * w; ex += z.exposure * w;
      gA += (z.grade?.amount ?? p.grade.amount) * w;
      gSat += (z.grade?.saturation ?? p.grade.saturation) * w;
      gCon += (z.grade?.contrast ?? p.grade.contrast) * w;
      hemi.color.r += zz.sky.r * w; hemi.color.g += zz.sky.g * w; hemi.color.b += zz.sky.b * w;
      hemi.groundColor.r += zz.ground.r * w; hemi.groundColor.g += zz.ground.g * w; hemi.groundColor.b += zz.ground.b * w;
      fog.color.r += zz.fog.r * w; fog.color.g += zz.fog.g * w; fog.color.b += zz.fog.b * w;
      const sn = LOOK_SNOW_SHADOW.value;
      sn.r += zz.snow.r * w; sn.g += zz.snow.g * w; sn.b += zz.snow.b * w;
      g.shadows.r += zz.gS.r * w; g.shadows.g += zz.gS.g * w; g.shadows.b += zz.gS.b * w;
      g.highlights.r += zz.gH.r * w; g.highlights.g += zz.gH.g * w; g.highlights.b += zz.gH.b * w;
    }
    sun.intensity = p.sunIntensity * sunK;
    hemi.intensity = hemiI;
    // quality profile: a shorter view on Low (the fog hides the shorter draw distance)
    const fogK = profile().fogFarScale;
    fog.near = fogN * fogK;
    fog.far = fogF * fogK;
    lookZone.exposure = ex;
    g.amount = gA; g.saturation = gSat; g.contrast = gCon;
    // fog and lights belong to this rig
    if (scene.fog !== fog) scene.fog = fog;
    if (frame.current++ % 60 === 0) {
      scene.traverse((o) => {
        const l = o as Light & { isDirectionalLight?: boolean; isHemisphereLight?: boolean; isAmbientLight?: boolean };
        if ((l.isDirectionalLight || l.isHemisphereLight || l.isAmbientLight) && !l.userData.look && l.visible) {
          l.visible = false;
          others.current.push(l);
        }
      });
    }
    // the sun's shadow box rides along with the player
    const i = PLAYER_SEAT * 3;
    tmp.set(frameShared.pos[i]!, frameShared.pos[i + 1]!, frameShared.pos[i + 2]!);
    // snap to shadow texels so edges do not shimmer while moving
    const texel = 28 / Math.max(1, q.shadowMap || 1024);
    tmp.set(Math.round(tmp.x / texel) * texel, Math.round(tmp.y / texel) * texel, Math.round(tmp.z / texel) * texel);
    sun.target.position.copy(tmp);
    sun.position.copy(tmp).addScaledVector(p.sunDir, 70);
    sun.target.updateMatrixWorld();
  }, -0.4);

  useEffect(() => () => {
    for (const l of others.current) l.visible = true;
    others.current = [];
  }, []);

  return (
    <>
      <primitive object={sun} />
      <primitive object={sun.target} />
      <primitive object={hemi} />
    </>
  );
}
