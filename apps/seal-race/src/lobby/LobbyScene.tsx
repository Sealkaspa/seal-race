/**
 * The 3-D lobby: a small snowy plaza at dusk. Snow ground and banks, pines,
 * an igloo with a warm glow, teal and gold bunting, the Glacier mountains on
 * their rings and light snowfall. The party stands on glowing pedestals: you
 * in the centre, two friends to the left and one to the right, a little
 * behind. After a race the winner stands on a raised gold pedestal holding
 * the trophy.
 *
 * It is its own scene: App mounts it instead of the race scene while the
 * screen is 'lobby', so the race scene is unmounted (and this one is
 * unmounted when the race mounts). Its own light rig, fog, environment and
 * post chain (bloom, soft depth of field on the background, ACES).
 */
import { Suspense, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import type { ThreeEvent } from '@react-three/fiber';
import {
  AdditiveBlending, BackSide, Color, CylinderGeometry, DirectionalLight, Float32BufferAttribute, Fog, Group, HalfFloatType,
  HemisphereLight, InstancedBufferAttribute, InstancedMesh, Matrix4, Mesh, PCFSoftShadowMap, PlaneGeometry, PMREMGenerator, PointLight, RingGeometry, Scene,
  ShaderMaterial, SphereGeometry, TorusGeometry, Vector3,
} from 'three';
import type { BufferGeometry, Material, PerspectiveCamera, WebGLRenderer } from 'three';
import {
  BloomEffect, DepthOfFieldEffect, EffectPass, FXAAEffect, RenderPass, SMAAEffect, SMAAPreset, ToneMappingEffect, ToneMappingMode, VignetteEffect,
} from 'postprocessing';
import { MAT, tickLook, LOOK_SNOW_SHADOW } from '../render/look/materials';
import { tierDpr, useLookQuality } from '../render/look/quality';
import { LookComposer } from '../render/look/composer';
import { SKY_PRESETS } from '../render/sky/presets';
import type { SkyPreset } from '../render/sky/presets';
import { skyTime, syncFog } from '../render/sky/common';
import type { TrackExtent } from '../render/sky/common';
import { SkyDome } from '../render/sky/SkyDome';
import { BackdropRings } from '../render/sky/BackdropRings';
import { Snowfall } from '../render/weather/Snowfall';
import { Igloos, IGLOO_SCALE } from '../render/props/Igloos';
import { PineForest, pineMatrices } from '../render/props/PineForest';
import { PuffPool } from '../render/props/SnowPuffs';
import { Trophy } from '../render/props/Trophy';
import { buildBuntingSpan, BUNTING_TOP_Y } from '../render/props/glacier';
import { getModel, useModelsReady } from '../render/models/ModelLibrary';
import { createSeal, useSealAsset } from '../render/seal/rig';
import { useSceneSweep } from '../render/sceneSweep';
import { holdLobbyPins, holdShaderDisposal, pinPrograms, postMaterials, releaseLobbyPins, sceneMaterials } from '../render/warm';
import type { SealInstance } from '../render/seal/rig';
import { POSES, PoseMix, fitPoses } from '../render/seal/poses';
import { sealAnchors } from '../render/seal/attach';
import { wearOnSeal } from '../render/seal/cosmetics';
import { blurActive, useUi } from '../store';
import { setBotCount, useLobby } from './store';
import { getRunner } from '../game/loop';
import { effectiveBots, stepBots } from './bots';
import { LOBBY_SIZE } from './types';
import { beginRaceLoading, useLoading } from './loading';
import type { LobbyState } from './store';
import {
  backRowWanted, closeSpot, newRiseBursts, riseBurstsDue, farSpot, groundY, hopAt, hopFrom, HOP_S, lobbySpots, PEDESTALS, RISE_S, riseEase, RISER_H, riserHeight, ROW,
  shadowSpot, SINK_AFTER_S, SINK_S, spotHeight, SPOTS, SUNK_DEPTH,
} from './spots';
import type { SpotEntry } from './spots';
import { bodyHex } from './types';
import { LobbyTags } from '../ui/lobby/LobbyTags';
import { playSound } from '../audio';
import { HeartFx, LOVE_SECONDS } from './heartFx';
import { LOCAL_LOVE, onLove } from './love';
import { SealEmotes } from '../render/seal/emotes'; // EMOTES
import { LOCAL_EMOTE, onEmote } from './emotes'; // EMOTES
import { EMOTE_HEART } from '@kasseal/seal-race-net'; // EMOTES
import { fitOf } from '../render/seal/cosmetics';
import { demoAdd, demoLobby, demoMove } from './demo';
import { LOBBY_MODELS, prefetchTrack, useSettledTrack, whenLobbyLoaded } from '../render/models/manifest';

// ------------------------------------------------------------------ layout

/** Camera for ten pedestals: back and up enough that both arcs fit between the side panels. */
export const CAM_BASE = new Vector3(-0.2, 2.5, 8.0);
export const CAM_LOOK = new Vector3(-0.2, 1.05, -1.6);
/** Front row only: dolly in a little (the front row is the widest arc, so not much) and look at it. */
const FRONT_DOLLY = 0.9;
const FRONT_LOOK_SHIFT = new Vector3(0, -0.12, 0.75);
const FRONT_CAM_SHIFT = new Vector3(0, -0.3, 0.2);
/**
 * Share of the screen width left clear between the side panels (21 rem each) that CAM_BASE was framed
 * for; a narrower clear band (1366 px wide) dollies the camera back along its view line.
 */
const FRAME_CLEAR = 0.52;
const PANEL_REM = 21;

/** How far to dolly back (1 = CAM_BASE) for a canvas `width` px wide: both arcs stay between the panels. */
export function frameDolly(width: number, remPx = 16): number {
  const clear = Math.max(0.3, 1 - (2 * PANEL_REM * remPx) / Math.max(1, width));
  return Math.min(1.3, Math.max(0.86, FRAME_CLEAR / clear));
}

/** Shared per-frame lobby state (seals, camera, post read it). */
export const lobbyFx = {
  /** Seconds since the launch (hop off + swoop) began, -1 = idle. */
  launch: -1,
  /** Your seal's yaw offset from dragging / A-D (radians). */
  yaw: 0,
  yawVel: 0,
  dragging: false,
  /** The lobby's seals have drawn (the lobby loading veil lifts). */
  drawn: false,
  /** The back row: wanted up, linear progress 0..1 (0 = under the snow), eased height 0..1. */
  backUp: false,
  backT: 0,
  backRise: 0,
  /** Canvas-clock time the back row last started rising (-1 = never): the seals add the snow burst. */
  riseAt: -1,
};
const LAUNCH_S = 1.3;
/** The loading screen starts fading in this far into the swoop. */
const LOADING_AT = 0.85;

// ------------------------------------------------------------------ dusk sky + light

const DUSK_SKY: SkyPreset = {
  ...SKY_PRESETS.glacier,
  sun: new Vector3(0.62, 0.05, -1).normalize(),
  zenith: '#2c4a86',
  horizon: '#f3b98f',
  band: '#c89ac4',
  bandAmt: 0.5,
  glow: '#ffae6b',
  glowAmt: 1.1,
  disc: 10,
  cloudLit: '#ffd7b4',
  cloudShade: '#6d7aa8',
  cloudCover: 0.42,
  cloudOpacity: 0.7,
  cloudSpeed: 0.5,
  aurora: 0.55,
  haze: '#c9b8cf',
  snow: { fall: 0.6, wind: [0.4, 0.15], opacity: 0.7, density: 0.35 },
  birds: 0,
  seals: 0,
};
const EXT: TrackExtent = { center: new Vector3(0, 0, 0), floor: -3, top: 0, mean: 0, radius: 40 };
const FOG = '#9d9cc0';

function duskEnvironment(gl: WebGLRenderer) {
  const s = new Scene();
  const mat = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    uniforms: { uDir: { value: DUSK_SKY.sun.clone() } },
    vertexShader: 'varying vec3 vDir; void main() { vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform vec3 uDir; varying vec3 vDir;
      void main() {
        vec3 d = normalize(vDir);
        vec3 zen = vec3(0.10, 0.17, 0.42), hor = vec3(1.0, 0.66, 0.48), gnd = vec3(0.55, 0.55, 0.68);
        vec3 col = d.y >= 0.0 ? mix(hor, zen, smoothstep(0.0, 0.6, d.y)) : mix(hor * 0.8, gnd, smoothstep(0.0, 0.3, -d.y));
        float s = max(dot(d, normalize(uDir)), 0.0);
        col += vec3(1.0, 0.6, 0.3) * (pow(s, 200.0) * 6.0 + pow(s, 8.0) * 0.5);
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  const sphere = new SphereGeometry(10, 32, 16);
  s.add(new Mesh(sphere, mat));
  const pm = new PMREMGenerator(gl);
  const rt = pm.fromScene(s, 0.02, 0.1, 100);
  pm.dispose();
  mat.dispose();
  sphere.dispose();
  return rt;
}

/**
 * The dusk environment map, made once per GL context and kept across races: the PMREM pass compiles its blur
 * shaders and renders synchronously, which froze every return from the results to the lobby.
 */
let duskEnv: { ctx: unknown; rt: ReturnType<typeof duskEnvironment> } | null = null;
function lobbyEnvironment(gl: WebGLRenderer) {
  const ctx = gl.getContext();
  if (duskEnv?.ctx !== ctx) {
    duskEnv?.rt.dispose();
    duskEnv = { ctx, rt: duskEnvironment(gl) };
  }
  return duskEnv.rt;
}

function LobbyLights() {
  const q = useLookQuality();
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  const setDpr = useThree((s) => s.setDpr);
  const rig = useMemo(() => {
    // low warm sun from behind-right (rim light on the seals), a cool sky fill, the igloo's warm pool
    const sun = new DirectionalLight('#ffb27a', 2.1);
    sun.position.set(9, 6, -12);
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.03;
    sun.shadow.radius = 5;
    const c = sun.shadow.camera;
    c.left = -8; c.right = 8; c.top = 8; c.bottom = -8; c.near = 1; c.far = 40;
    const key = new DirectionalLight('#c9d4ff', 0.55);
    key.position.set(-4, 7, 9);
    const hemi = new HemisphereLight('#6a7fc4', '#d9b3a3', 0.6);
    const igloo = new PointLight('#ffb05a', 14, 11, 1.6);
    igloo.position.set(-2.9, 1.0, -7.4);
    const fill = new PointLight('#7ff0e0', 3.5, 7, 1.8);
    fill.position.set(0, 0.5, 1.6);
    return { sun, key, hemi, igloo, fill };
  }, []);
  // <primitive> objects are never disposed by R3F: free the sun's shadow map (1024² colour + depth) on unmount,
  // or every lobby visit leaves one behind
  useEffect(() => () => { for (const l of [rig.sun, rig.key, rig.hemi, rig.igloo, rig.fill]) l.dispose(); }, [rig]);
  useEffect(() => {
    const on = q.shadowMap > 0;
    gl.shadowMap.enabled = on;
    gl.shadowMap.type = PCFSoftShadowMap;
    rig.sun.castShadow = on;
    if (on) rig.sun.shadow.mapSize.set(q.shadowMap, q.shadowMap);
    gl.shadowMap.needsUpdate = true;
    setDpr(tierDpr(q));
    scene.traverse((o) => {
      const m = (o as Mesh).material as Material | Material[] | undefined;
      if (m) for (const mm of Array.isArray(m) ? m : [m]) mm.needsUpdate = true;
    });
  }, [q, gl, rig, scene, setDpr]);
  useEffect(() => {
    const env = lobbyEnvironment(gl);
    const prevEnv = scene.environment, prevFog = scene.fog, prevI = scene.environmentIntensity;
    scene.environment = env.texture;
    scene.environmentIntensity = 0.5;
    scene.fog = new Fog(FOG, 60, 320);
    LOOK_SNOW_SHADOW.value.set('#9ea6dc');
    return () => {
      scene.environment = prevEnv;
      scene.environmentIntensity = prevI;
      scene.fog = prevFog;
    };
  }, [gl, scene]);
  useFrame((st, dt) => {
    tickLook(dt);
    skyTime.value += Math.min(dt, 0.1);
    syncFog(st.scene);
    // igloo flicker
    rig.igloo.intensity = 14 + Math.sin(st.clock.elapsedTime * 7.3) * 0.8 + Math.sin(st.clock.elapsedTime * 2.1) * 1.1;
  });
  return (
    <>
      <primitive object={rig.sun} />
      <primitive object={rig.sun.target} />
      <primitive object={rig.key} />
      <primitive object={rig.hemi} />
      <primitive object={rig.igloo} />
      <primitive object={rig.fill} />
    </>
  );
}

// ------------------------------------------------------------------ the plaza

function useDisposable<T extends { dispose(): void }>(make: () => T[], deps: unknown[]): T[] {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const list = useMemo(make, deps);
  useEffect(() => () => { for (const x of list) x.dispose(); }, [list]);
  return list;
}

function Ground() {
  const [geo] = useDisposable(() => {
    const g = new PlaneGeometry(260, 260, 200, 200);
    g.rotateX(-Math.PI / 2);
    const p = g.getAttribute('position');
    for (let i = 0; i < p.count; i++) p.setY(i, groundY(p.getX(i), p.getZ(i)));
    g.computeVertexNormals();
    return [g];
  }, []);
  return <mesh geometry={geo!} material={MAT.snow} receiveShadow name="lobby-ground" />;
}

/**
 * Soft radial glow card (additive), for the pedestal light on the snow. Instanced: per pedestal
 * `aLevel` (0 dark .. 1 you) and `aOpen` (1 = an open seat: a dashed ring that turns slowly).
 */
function glowMaterial(color: string, strength: number): ShaderMaterial {
  return new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    uniforms: { uColor: { value: new Color(color).multiplyScalar(strength) }, uTime: { value: 0 } },
    vertexShader: `attribute float aLevel; attribute float aOpen; varying vec2 vUv; varying float vLevel; varying float vOpen;
      void main() {
        vUv = uv; vLevel = aLevel; vOpen = aOpen;
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `uniform vec3 uColor; uniform float uTime; varying vec2 vUv; varying float vLevel; varying float vOpen;
      void main() {
        vec2 d = vUv - 0.5;
        float r = length(d) * 2.0;
        float ring = smoothstep(0.62, 0.7, r) * (1.0 - smoothstep(0.74, 0.86, r));
        float pool = (1.0 - smoothstep(0.0, 1.0, r)) * 0.35;
        // an open seat: the ring breaks into 14 dashes that turn slowly, a faint pool
        float a = atan(d.y, d.x) + uTime * 0.25;
        float dash = smoothstep(0.2, 0.35, abs(fract(a * 14.0 / 6.2831853) - 0.5) * 2.0);
        ring *= mix(1.0, dash, vOpen);
        pool *= 1.0 - 0.6 * vOpen;
        float k = 1.0 + (1.0 - vOpen) * 0.12 * sin(uTime * 3.0);
        gl_FragColor = vec4(uColor * (ring * 1.3 + pool) * k * vLevel, 1.0);
      }`,
  });
}

/** Glow levels: your pedestal, a friend's, an open seat. */
const LEVEL_YOU = 1, LEVEL_TAKEN = 0.55, LEVEL_OPEN = 0.26;

/**
 * The ten pedestals, instanced (one draw per part for all ten): a packed-snow disc with a soft gold
 * rim and a teal ring of light on the snow; the back arc stands on snow risers. Open seats are dim,
 * with a dashed ring. The post-race winner's pedestal (centre) is raised and gold.
 */
/** Can the local player add a bot now (the host of a private room or the practice lobby, between races)? */
function canAddBot(): boolean {
  const s = useLobby.getState();
  if (s.kind === 'public' || s.menu || s.view === 'launch' || s.phase !== 'lobby' || lobbyFx.launch >= 0) return false;
  if (!s.youId || s.youId !== s.hostId || s.backend === null) return false;
  const humans = s.players.filter((p) => !p.bot).length;
  return effectiveBots(humans, s.bots) < LOBBY_SIZE - humans;
}

function Pedestals({ entries }: { entries: (SpotEntry | null)[] }) {
  const gl = useThree((s) => s.gl);
  const view = useLobby((s) => s.view);
  const post = view === 'post';
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const backIdx = useMemo(() => SPOTS.map((_, i) => i).filter((i) => riserHeight(i) > 0), []);
  const parts = useMemo(() => {
    const disc = new CylinderGeometry(0.82, 0.92, 0.16, 48, 1);
    disc.translate(0, 0.08, 0);
    const riser = new CylinderGeometry(1.02, 1.32, RISER_H + 0.3, 40, 1);
    riser.translate(0, (RISER_H + 0.3) / 2 - 0.3, 0);
    const rimTop = new TorusGeometry(0.82, 0.022, 8, 64);
    rimTop.rotateX(Math.PI / 2);
    rimTop.translate(0, 0.16, 0);
    const ringTop = new RingGeometry(0.5, 0.56, 64);
    ringTop.rotateX(-Math.PI / 2);
    ringTop.translate(0, 0.162, 0);
    const glow = new PlaneGeometry(3.2, 3.2);
    glow.rotateX(-Math.PI / 2);
    const gold = new CylinderGeometry(0.86, 0.98, 0.6, 48, 1);
    gold.translate(0, 0.3, 0);
    const goldTop = new CylinderGeometry(0.78, 0.86, 0.06, 48, 1);
    goldTop.translate(0, 0.63, 0);
    const goldRing = new TorusGeometry(0.9, 0.03, 8, 64);
    goldRing.rotateX(Math.PI / 2);
    goldRing.translate(0, 0.6, 0);
    const goldGlow = new PlaneGeometry(4, 4);
    goldGlow.rotateX(-Math.PI / 2);
    return { disc, riser, rimTop, ringTop, glow, gold, goldTop, goldRing, goldGlow };
  }, []);
  const mats = useMemo(() => ({ teal: glowMaterial('#4ff3df', 1.4), gold: goldGlowMaterial() }), []);
  const inst = useMemo(() => {
    const n = PEDESTALS;
    const mk = (g: BufferGeometry, m: Material, count: number, name: string) => {
      const im = new InstancedMesh(g, m, count);
      im.name = name;
      im.frustumCulled = false;
      return im;
    };
    const disc = mk(parts.disc, MAT.snow, n, 'lobby-pedestal-disc');
    disc.castShadow = true; disc.receiveShadow = true;
    const riser = mk(parts.riser, MAT.snow, backIdx.length, 'lobby-pedestal-riser');
    riser.receiveShadow = true;
    const rim = mk(parts.rimTop, MAT.glowGold, n, 'lobby-pedestal-rim');
    const ring = mk(parts.ringTop, MAT.glowTeal, n, 'lobby-pedestal-ring');
    const glow = mk(parts.glow, mats.teal, n, 'lobby-pedestal-glow');
    glow.renderOrder = 2;
    const level = new InstancedBufferAttribute(new Float32Array(n).fill(LEVEL_OPEN), 1);
    const open = new InstancedBufferAttribute(new Float32Array(n).fill(1), 1);
    parts.glow.setAttribute('aLevel', level);
    parts.glow.setAttribute('aOpen', open);
    const m = new Matrix4();
    const white = new Color(1, 1, 1);
    SPOTS.forEach(([x, , z], i) => {
      const y = groundY(x, z);
      m.makeTranslation(x, y + riserHeight(i), z);
      disc.setMatrixAt(i, m); rim.setMatrixAt(i, m); ring.setMatrixAt(i, m);
      m.makeTranslation(x, y + riserHeight(i) + 0.03, z);
      glow.setMatrixAt(i, m);
      rim.setColorAt(i, white); ring.setColorAt(i, white);
    });
    const one = new Vector3(1, 1, 1);
    /**
     * The back row at `rise` (0 = under the snow, 1 = up): risers, discs, rims, rings and glow cards move
     * down by SUNK_DEPTH * (1 - rise); the glow card shrinks away so nothing shows through the snow.
     */
    const placeBack = (rise: number) => {
      const dy = -SUNK_DEPTH * (1 - rise);
      backIdx.forEach((i, k) => {
        const [x, , z] = SPOTS[i]!;
        const y = groundY(x, z) + dy;
        // the riser geometry is RISER_H tall (plus 0.3 m sunk into the snow); the top step is scaled up
        const sy = (riserHeight(i) + 0.3) / (RISER_H + 0.3);
        m.makeTranslation(x, y - 0.3 * (1 - sy), z);
        m.scale(new Vector3(1, sy, 1));
        riser.setMatrixAt(k, m);
        m.makeTranslation(x, y + riserHeight(i), z);
        disc.setMatrixAt(i, m); rim.setMatrixAt(i, m); ring.setMatrixAt(i, m);
        const g = rise < 0.75 ? 0.0001 : (rise - 0.75) / 0.25;
        m.makeTranslation(x, groundY(x, z) + riserHeight(i) + 0.03, z).scale(one.setScalar(g));
        glow.setMatrixAt(i, m);
      });
      for (const im of [riser, disc, rim, ring, glow]) im.instanceMatrix.needsUpdate = true;
    };
    placeBack(lobbyFx.backRise);
    return { disc, riser, rim, ring, glow, level, open, placeBack };
  }, [parts, mats, backIdx]);
  useEffect(() => () => {
    for (const g of Object.values(parts)) (g as BufferGeometry).dispose();
    for (const mm of Object.values(mats)) mm.dispose();
    for (const im of [inst.disc, inst.riser, inst.rim, inst.ring, inst.glow]) im.dispose();
  }, [parts, mats, inst]);
  const cur = useMemo(() => ({ level: new Float32Array(PEDESTALS).fill(LEVEL_OPEN), open: new Float32Array(PEDESTALS).fill(1), c: new Color() }), []);
  // the post view's gold pedestal replaces the centre disc
  useEffect(() => {
    const m = new Matrix4();
    const [x, , z] = SPOTS[0]!;
    m.makeTranslation(x, groundY(x, z), z);
    if (post) m.scale(new Vector3(0.0001, 0.0001, 0.0001));
    for (const im of [inst.disc, inst.rim, inst.ring]) { im.setMatrixAt(0, m); im.instanceMatrix.needsUpdate = true; }
    m.makeTranslation(x, groundY(x, z) + 0.03, z);
    if (post) m.scale(new Vector3(0.0001, 0.0001, 0.0001));
    inst.glow.setMatrixAt(0, m);
    inst.glow.instanceMatrix.needsUpdate = true;
  }, [post, inst]);
  const row = useRef({ born: -1, downFor: 0, shown: -1 });
  useEffect(() => () => { lobbyFx.backUp = false; lobbyFx.backT = 0; lobbyFx.backRise = 0; lobbyFx.riseAt = -1; }, []);
  useFrame((st, rawDt) => {
    const dt = Math.min(rawDt, 0.1);
    for (const mm of Object.values(mats)) mm.uniforms.uTime!.value = st.clock.elapsedTime;
    const es = entriesRef.current;
    // the back row: up the moment the front row is full; down again only when it is
    // empty and fewer than five are seated, after a short wait. When the lobby opens it is simply there.
    const R = row.current;
    if (R.born < 0) R.born = st.clock.elapsedTime;
    const opening = st.clock.elapsedTime - R.born < 0.5;
    if (backRowWanted(es)) { R.downFor = 0; lobbyFx.backUp = true; }
    else if ((R.downFor += dt) >= SINK_AFTER_S || opening) lobbyFx.backUp = false;
    const was = lobbyFx.backT;
    if (opening) lobbyFx.backT = lobbyFx.backUp ? 1 : 0;
    else if (lobbyFx.backUp) lobbyFx.backT = Math.min(1, lobbyFx.backT + dt / RISE_S);
    else lobbyFx.backT = Math.max(0, lobbyFx.backT - dt / SINK_S);
    if (was === 0 && lobbyFx.backT > 0 && !opening) lobbyFx.riseAt = st.clock.elapsedTime;
    lobbyFx.backRise = riseEase(lobbyFx.backT);
    if (lobbyFx.backRise !== R.shown) { R.shown = lobbyFx.backRise; inst.placeBack(R.shown); }
    // levels ease toward who stands where (a seat lights up as its seal lands)
    let dirty = false;
    for (let i = 0; i < PEDESTALS; i++) {
      const e = es[i];
      const landed = !!e && (seatLanded[i] ?? true);
      const toL = !landed ? LEVEL_OPEN : e.you ? LEVEL_YOU : LEVEL_TAKEN;
      const toO = landed ? 0 : 1;
      const l = damp(cur.level[i]!, toL, 6, dt), o = damp(cur.open[i]!, toO, 8, dt);
      if (Math.abs(l - cur.level[i]!) > 1e-4 || Math.abs(o - cur.open[i]!) > 1e-4) dirty = true;
      cur.level[i] = l; cur.open[i] = o;
    }
    if (!dirty) return;
    (inst.level.array as Float32Array).set(cur.level);
    (inst.open.array as Float32Array).set(cur.open);
    inst.level.needsUpdate = true;
    inst.open.needsUpdate = true;
    for (let i = 0; i < PEDESTALS; i++) {
      // the gold rim and teal ring dim on an open seat
      const k = 0.3 + 0.7 * (1 - cur.open[i]!);
      inst.rim.setColorAt(i, cur.c.setScalar(k));
      inst.ring.setColorAt(i, cur.c.setScalar(0.25 + 0.75 * (cur.level[i]! / LEVEL_YOU)));
    }
    inst.rim.instanceColor!.needsUpdate = true;
    inst.ring.instanceColor!.needsUpdate = true;
  });
  const [gx, , gz] = SPOTS[0]!;
  const gy = groundY(gx, gz);
  return (
    <group name="lobby-pedestals">
      <primitive object={inst.riser} />
      <primitive
        object={inst.disc}
        // the host clicks a dimmed (open) pedestal to add a bot there (private rooms and practice)
        onClick={(e: ThreeEvent<MouseEvent>) => {
          const i = e.instanceId;
          if (i === undefined || entriesRef.current[i] || !canAddBot()) return;
          e.stopPropagation();
          const s = useLobby.getState();
          setBotCount(stepBots(s.players.filter((p) => !p.bot).length, s.bots, +1));
        }}
        onPointerMove={(e: ThreeEvent<PointerEvent>) => {
          const i = e.instanceId;
          const on = i !== undefined && !entriesRef.current[i] && canAddBot();
          gl.domElement.style.cursor = on ? 'pointer' : 'grab';
        }}
        onPointerOut={() => { gl.domElement.style.cursor = 'grab'; }}
      />
      <primitive object={inst.rim} />
      <primitive object={inst.ring} />
      <primitive object={inst.glow} />
      {post && (
        <group position={[gx, gy, gz]}>
          <mesh geometry={parts.gold} material={MAT.gold} castShadow receiveShadow />
          <mesh geometry={parts.goldTop} material={MAT.snow} receiveShadow />
          <mesh geometry={parts.goldRing} material={MAT.glowGold} />
          <mesh geometry={parts.goldGlow} material={mats.gold} position={[0, 0.03, 0]} renderOrder={2} />
        </group>
      )}
    </group>
  );
}

/** The gold pool under the winner (one card, not instanced). */
function goldGlowMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    uniforms: { uColor: { value: new Color('#ffc56b').multiplyScalar(1.6) }, uTime: { value: 0 } },
    vertexShader: 'varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform vec3 uColor; uniform float uTime; varying vec2 vUv;
      void main() {
        float r = length(vUv - 0.5) * 2.0;
        float ring = smoothstep(0.62, 0.7, r) * (1.0 - smoothstep(0.74, 0.86, r));
        float pool = (1.0 - smoothstep(0.0, 1.0, r)) * 0.35;
        gl_FragColor = vec4(uColor * (ring * 1.3 + pool) * (1.0 + 0.35 * sin(uTime * 3.0)), 1.0);
      }`,
  });
}

/** Per pedestal: has its seal landed (false while it is still hopping in)? Written by the seals, read by the pedestals. */
const seatLanded: boolean[] = Array.from({ length: PEDESTALS }, () => true);

function Bunting() {
  const built = useMemo(() => {
    const g = new Group();
    g.name = 'lobby-bunting';
    const poleParts = getModel('bunting-pole').parts;
    const s = 1.7;
    const poles: [number, number][] = [[-7.4, -2.6], [-4.2, -5.6], [0, -6.6], [4.2, -5.6], [7.4, -2.6]];
    const tops = poles.map(([x, z]) => new Vector3(x, groundY(x, z) + BUNTING_TOP_Y * s, z));
    for (const [i, [x, z]] of poles.entries()) {
      for (const p of poleParts) {
        const m = new Mesh(p.geometry, p.material);
        m.position.set(x, groundY(x, z), z);
        m.scale.setScalar(s);
        m.castShadow = true;
        m.name = `bunting-pole-${i}`;
        g.add(m);
      }
    }
    const teal = new Color('#4fd6c4'), gold = new Color('#ffc56b');
    for (let i = 0; i < tops.length - 1; i++) {
      for (const part of buildBuntingSpan(tops[i]!, tops[i + 1]!, { drop: 0.55, spacing: 0.55, seed: i })) {
        if (part.name === 'flags') {
          // our colours: teal and gold flags in turn
          const geo = part.geometry;
          const pos = geo.getAttribute('position');
          const a = tops[i]!, b = tops[i + 1]!;
          const len = a.distanceTo(b);
          const nFlags = Math.max(2, Math.floor(len / 0.55));
          const col = new Float32Array(pos.count * 3);
          for (let v = 0; v < pos.count; v++) {
            const t = ((pos.getX(v) - a.x) * (b.x - a.x) + (pos.getZ(v) - a.z) * (b.z - a.z)) / (len * len);
            const k = Math.min(nFlags - 1, Math.max(0, Math.floor(t * nFlags)));
            const c = k % 2 === 0 ? teal : gold;
            col[v * 3] = c.r; col[v * 3 + 1] = c.g; col[v * 3 + 2] = c.b;
          }
          geo.setAttribute('color', new Float32BufferAttribute(col, 3));
        }
        const m = new Mesh(part.geometry, part.material);
        // no flag shadows: at a low dusk sun they streak across the plaza
        m.castShadow = false;
        g.add(m);
      }
    }
    return g;
  }, []);
  return <primitive object={built} />;
}

function Dressing() {
  const igloos = useMemo(() => {
    const at = (x: number, z: number) => {
      const yaw = Math.atan2(-x, -z) + 0.35;
      return new Matrix4().makeRotationY(yaw).scale(new Vector3(IGLOO_SCALE, IGLOO_SCALE, IGLOO_SCALE)).setPosition(x, groundY(x, z) - 0.05, z);
    };
    return [at(-3.4, -9.2)];
  }, []);
  const trees = useMemo(() => {
    const pts: Vector3[] = [];
    let seed = 7;
    const r = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    // a ring of pines behind the plaza, thicker toward the back; none in front of the camera
    for (let i = 0; i < 70; i++) {
      const a = -Math.PI * 0.1 - r() * Math.PI * 0.8 - (r() < 0.25 ? Math.PI * 0.15 : 0);
      const d = 12 + r() * 26 + (i < 14 ? -1.5 : 0);
      const x = Math.cos(a) * d * 1.15, z = Math.sin(a) * d;
      if (Math.hypot(x + 3.4, z + 9.2) < 4.5) continue;
      pts.push(new Vector3(x, groundY(x, z) - 0.1, z));
    }
    // two close pines framing the plaza
    pts.push(new Vector3(-9.5, groundY(-9.5, -1.5), -1.5), new Vector3(9.8, groundY(9.8, -3.6), -3.6), new Vector3(11, groundY(11, 1.2), 1.2));
    return pineMatrices(pts, 11, [0.8, 1.5]);
  }, []);
  return (
    <>
      <Igloos placements={igloos} steam={18} />
      <PineForest trees={trees} switchAt={45} far={400} />
      <Bunting />
    </>
  );
}

// ------------------------------------------------------------------ seals

interface SealRun {
  seal: SealInstance;
  /** Who stands here (player id), '' = nobody. */
  who: string;
  /** Seconds since this seal started hopping in (< 0: waiting its turn, hidden). */
  drop: number;
  /** Arrived with the lobby itself (no landing sound). */
  quiet: boolean;
  /** Seconds into hopping off the pedestal (a room merge moves everyone), -1 = not leaving. */
  out: number;
  /** The hop is on the spot (your seal when the room changes under it). */
  inPlace: boolean;
  visible: number;
  yaw: number;
  headYaw: number;
  headYawTo: number;
  headTilt: number;
  nextLook: number;
  nextWave: number;
  wave: number;
  nextShift: number;
  shift: number;
  ph: number;
  tint: string | null;
  /** Seconds into a quick clap (a friend pressed Ready), -1 = none. */
  clap: number;
  /** The "Kaspa Love" heart throw: seconds into it, -1 = none; `loveSpawn`: throw the heart this frame. */
  love: number;
  loveSpawn: boolean;
  ready: boolean;
}

const mix = new PoseMix();
/** Idle / greeting wave and Ready clap lengths (s), and how far the trophy pedestal stands beside the winner (m) ... */
const WAVE_S = 1.5;
const CLAP_S = 1.2;
const TROPHY_SIDE = -1.0;
/** ... and how far in front (m): clear of the pedestal beside it, now that ten stand close together. */
const TROPHY_FWD = 1.0;

function damp(a: number, b: number, rate: number, dt: number): number {
  return a + (b - a) * (1 - Math.exp(-rate * dt));
}

function LobbySeals({ entries }: { entries: (SpotEntry | null)[] }) {
  const asset = useSealAsset();
  const camera = useThree((s) => s.camera);
  const size = useThree((s) => s.size);
  const gl = useThree((s) => s.gl);
  const group = useRef<Group>(null);
  const runs = useMemo<SealRun[]>(() => {
    if (!asset) return [];
    const fit = createSeal(asset);
    fitPoses(fit);
    fit.dispose();
    return SPOTS.map((_, i) => {
      const seal = createSeal(asset);
      sealAnchors(seal);
      // the front arc casts sun shadows; the back arc keeps to its riser's shade
      seal.hero.castShadow = shadowSpot(i);
      seal.group.visible = false;
      return {
        seal, who: '', drop: 99, quiet: true, out: -1, inPlace: false, visible: 0, yaw: 0, headYaw: 0, headYawTo: 0, headTilt: 0, nextLook: 1 + i * 0.7, nextWave: 3 + i * 2.3,
        wave: -1, nextShift: 5 + i * 1.9, shift: -1, ph: i * 1.37, tint: null, clap: -1, ready: false, love: -1, loveSpawn: false,
      };
    });
  }, [asset]);
  // bone textures and cloned materials of the pedestal seals: freed when the lobby unmounts
  useEffect(() => () => { for (const r of runs) r.seal.dispose(); }, [runs]);
  const puffs = useMemo(() => new PuffPool(16, 26, { color: '#ffffff', rim: '#b8c6e8', alpha: 0.95 }), []);
  useEffect(() => () => puffs.dispose(), [puffs]);
  // the CLOSE tier (50k seal and poses, 2048 colour + normal map): after the lobby's own files are in.
  // Not on tiers without CLOSE models (Low): never loaded there.
  // with ten seals on screen only you and your two neighbours get it; the rest draw the game seal
  const closeOk = useLookQuality().closeModels;
  // tiers without CLOSE models (Low): the back arc and the outer front seats draw the seal's LOD
  const lowLod = !closeOk;
  useEffect(() => {
    let live = true;
    if (!closeOk) { for (const r of runs) r.seal.setClose(false); return; }
    void whenLobbyLoaded().then(() => { if (live) runs.forEach((r, i) => r.seal.setClose(closeSpot(i))); });
    return () => { live = false; };
  }, [runs, closeOk]);
  const born = useRef(-1);
  const bursts = useRef(newRiseBursts());
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const trophyRef = useRef<Group>(null);
  const tmp = useMemo(() => ({ v: new Vector3() }), []);

  // the "Kaspa Love" hearts: a pool of hearts and one sparkle mesh
  const hearts = useMemo(() => new HeartFx(() => playSound('knock-pop', { gain: 0.45, rate: 1.5 })), []);
  useEffect(() => () => hearts.dispose(), [hearts]);
  // a heart from a player in this lobby (or your own, offline): that player's seal throws it
  useEffect(() => onLove((from) => {
    const es = entriesRef.current;
    const i = es.findIndex((e) => e !== null && (e.id === from || (from === LOCAL_LOVE && e.you)));
    const r = i >= 0 ? runs[i] : undefined;
    if (!r) return; // EMOTES: back to back, a new heart restarts the throw
    r.love = 0;
    r.loveSpawn = true;
  }), [runs]);
  // EMOTES: Fish Snack and Coin Flip on the seal of the player who sent it (the Heart is the throw above);
  // back to back, the newest one for a seal replaces the one it plays (the heart's Wave pose too)
  const emotes = useMemo(() => new SealEmotes(), []);
  useEffect(() => () => emotes.dispose(), [emotes]);
  useEffect(() => onEmote((ev) => {
    const i = entriesRef.current.findIndex((e) => e !== null && (e.id === ev.from || (ev.from === LOCAL_EMOTE && e.you)));
    const r = i >= 0 ? runs[i] : undefined;
    if (!r) return;
    if (ev.e === EMOTE_HEART) { emotes.stop(i); return; }
    r.love = -1;
    r.loveSpawn = false;
    emotes.start(i, ev.e, ev.offsetS, !!entriesRef.current[i]?.you);
  }), [emotes, runs]);

  useEffect(() => {
    const g = group.current;
    if (!g) return;
    for (const r of runs) g.add(r.seal.group);
    g.add(puffs.points);
    g.add(hearts.group);
    g.add(emotes.group);
    return () => { for (const r of runs) g.remove(r.seal.group); g.remove(puffs.points); g.remove(hearts.group); g.remove(emotes.group); };
  }, [runs, puffs, hearts, emotes]);

  useEffect(() => () => { lobbyFx.drawn = false; }, []);
  useFrame((st, rawDt) => {
    const dt = Math.min(rawDt, 0.1);
    hearts.update(dt, st.camera);
    emotes.update(dt, st.camera); // EMOTES
    const t = st.clock.elapsedTime;
    if (born.current < 0) born.current = t;
    // seconds since the lobby scene mounted (the canvas clock runs across lobby and race)
    const age = t - born.current;
    if (runs.length) lobbyFx.drawn = true;
    puffs.setViewport(size.height, gl.getPixelRatio());
    const view = useLobby.getState().view;
    const post = view === 'post';
    const launch = lobbyFx.launch;
    // your seal: drag / A-D spin with a little inertia, easing back toward the camera when let go
    if (!lobbyFx.dragging) {
      lobbyFx.yaw += lobbyFx.yawVel * dt;
      lobbyFx.yawVel *= Math.exp(-dt * 3.5);
      if (Math.abs(lobbyFx.yawVel) < 0.15) lobbyFx.yaw = damp(lobbyFx.yaw, Math.round(lobbyFx.yaw / (Math.PI * 2)) * Math.PI * 2, 0.6, dt);
    }
    const es = entriesRef.current;
    // a merge between races (lobby/store movedAt): the old room's seals hop off, the new room's hop on
    const movedAt = useLobby.getState().movedAt;
    const moving = movedAt > 0 && Date.now() - movedAt < 3000;
    let trophyAt: Vector3 | null = null;
    // the back row starts rising: a snow burst round each back pedestal and a low whump and rumble
    // (each burst once per rise: the settle once marked the rise as not yet done, so both replayed every frame)
    const due = riseBurstsDue(bursts.current, lobbyFx.riseAt, lobbyFx.backUp, lobbyFx.backT);
    if (due.rise) {
      SPOTS.forEach(([bx, , bz], k) => {
        if (ROW[k] !== 1) return;
        puffs.emit(tmp.v.set(bx, groundY(bx, bz) + 0.15, bz), { count: 30, speed: [0.8, 2.4], vy: [0.6, 1.8], size: [0.3, 0.75], jitter: 0.9, spread: Math.PI * 2 });
      });
      playSound('snow-whump', { gain: 0.8, rate: 0.7 });
      playSound('rock-thud', { gain: 0.45, rate: 0.55 });
    }
    // ... and a second, smaller burst as it settles
    if (due.settle) {
      SPOTS.forEach(([bx, , bz], k) => {
        if (ROW[k] === 1) puffs.emit(tmp.v.set(bx, groundY(bx, bz) + spotHeight(k, false), bz), { count: 12, speed: [0.3, 1], vy: [0.1, 0.6], size: [0.2, 0.45], jitter: 0.6 });
      });
      playSound('snow-puff', { gain: 0.5, rate: 0.8 });
    }
    runs.forEach((r, i) => {
      const e = es[i];
      const id = e?.id ?? '';
      if (moving && i === 0 && e?.you && r.who === id && r.drop > HOP_S + 0.9 && Date.now() - movedAt < 200) {
        // the room changed under you: your seal stays centred and gives a little hop on the spot
        r.drop = 0;
        r.inPlace = true;
        r.quiet = true;
      }
      if (id !== r.who) {
        if (moving && r.who && !(i === 0 && e?.you) && r.out < 0 && r.drop >= HOP_S) {
          // a merge: the seal standing here hops off first; the new one takes the pedestal after
          r.out = 0;
        } else if (r.out < 0 || r.out >= HOP_S) {
          // a new seal hops onto the pedestal with a puff and a soft thump. You are simply there; seals
          // already in the room when the lobby opens (or arriving with a merge) hop in one after another
          const opening = age < 1.2;
          // you keep the centre through a merge (your id may change with the room): a hop on the spot
          const stay = moving && i === 0 && !!e?.you && !!r.who;
          r.who = id;
          r.out = -1;
          r.inPlace = stay;
          r.quiet = opening || stay;
          r.drop = !id ? 99 : stay ? 0 : e?.you && opening ? 99 : opening ? -0.14 * i : moving ? -0.1 - 0.12 * i : 0;
        }
      }
      if (r.out >= 0 && r.out < HOP_S) {
        // hopping off: the hop-in played backwards, out to the snow behind the pedestal, then gone
        r.out += dt;
        const [ox, , oz] = SPOTS[i]!;
        const [hx, hz] = hopFrom(i);
        const h = hopAt(Math.min(HOP_S, r.out));
        const by = groundY(ox, oz) + spotHeight(i, post);
        const ty = groundY(ox + hx * 1.6, oz + hz * 1.6);
        r.seal.group.visible = r.out < HOP_S;
        r.seal.group.position.set(ox + hx * 1.6 * h.k, by + (ty - by) * h.k + h.lift, oz + hz * 1.6 * h.k);
        r.seal.showPose(null);
        r.seal.updatePose(dt, lowLod && farSpot(i));
        if (r.out < 0.04) puffs.emit(tmp.v.set(ox, by + 0.1, oz), { count: 14, speed: [0.3, 1.1], vy: [0.2, 0.8], size: [0.2, 0.45] });
        seatLanded[i] = false;
        emotes.apply(i, null, dt, 'trs'); // EMOTES: a seal hopping off ends its emote
        return;
      }
      const sg = r.seal.group;
      r.drop += dt;
      // a back-row seat waits under the rising row: its seal hops on once the row is up (staggered). In a
      // merge that brings the room past five, every arrival waits: the row rises first, then they hop in
      const holdBack = ROW[i] === 1 || (moving && !e?.you && lobbyFx.backUp);
      if (id && holdBack && lobbyFx.backT < 1 && r.drop < HOP_S) r.drop = Math.min(r.drop, ROW[i] === 1 ? -0.12 * (i - 4) : -0.1 - 0.12 * i);
      seatLanded[i] = !id || r.drop >= HOP_S;
      sg.visible = !!id && r.drop >= 0;
      if (!id || r.drop < 0) { r.visible = 0; emotes.apply(i, null, dt, 'trs'); return; }
      r.visible = 1;
      const tint = e ? bodyHex(e.loadout?.bodyColor) : null;
      if (tint !== r.tint) { r.tint = tint; r.seal.setTint(tint); }
      wearOnSeal(r.seal, { head: e?.loadout?.head, neck: e?.loadout?.neck, face: e?.loadout?.face, body: e?.loadout?.body }); // shop items (fitted files)
      const [sx, , sz] = SPOTS[i]!;
      const baseY = groundY(sx, sz) + spotHeight(i, post);
      // face the camera; yours also turns with the drag
      const face = Math.atan2(CAM_BASE.x - sx, CAM_BASE.z - sz) * 0.75;
      const mine = e?.you === true;
      r.yaw = face + (mine ? lobbyFx.yaw : 0);
      // hop-in: from the snow behind and beside the pedestal, an arc up onto it, a puff, two small bounces
      let x = sx, z = sz, y = baseY, sq = 0;
      if (r.drop < HOP_S) {
        const [hx, hz] = r.inPlace ? [0, 0] : hopFrom(i);
        const h = hopAt(r.drop, r.inPlace ? 0.55 : 1.05);
        const fromY = groundY(sx + hx, sz + hz);
        x = sx + hx * (1 - h.k);
        z = sz + hz * (1 - h.k);
        y = fromY + (baseY - fromY) * h.k + h.lift;
        // a little crouch before take-off, stretched in the air
        sq = r.drop < 0.06 ? 0.18 : -0.08 * Math.sin(h.k * Math.PI);
      } else if (r.drop < HOP_S + 0.88) {
        const k = (r.drop - HOP_S) / 0.88;
        y = baseY + Math.abs(Math.sin(k * Math.PI * 2)) * 0.18 * (1 - k);
        sq = Math.max(0, 1 - k * 6) * 0.25;
      }
      // a seal that just hopped in greets with a short wave; pressing Ready gives a quick clap
      if (!mine && r.drop >= HOP_S + 0.33 && r.drop - dt < HOP_S + 0.33 && r.wave < 0) r.wave = 0;
      const ready = !!e?.ready;
      if (ready && !r.ready && r.drop > HOP_S + 0.88) r.clap = 0;
      r.ready = ready;
      if (r.drop >= HOP_S && r.drop - dt < HOP_S) {
        puffs.emit(tmp.v.set(sx, baseY + 0.12, sz), { count: 26, speed: [0.6, 1.8], vy: [0.2, 1.1], size: [0.25, 0.6], jitter: 0.6, spread: Math.PI * 2 });
        if (!r.quiet) playSound('snow-puff', { gain: 0.55, pan: Math.max(-0.8, Math.min(0.8, sx / 5)) });
      }
      // launch: everyone hops off toward the start, staggered
      if (launch >= 0) {
        const k = Math.min(1, Math.max(0, (launch - i * 0.06) / 0.7));
        y += Math.sin(k * Math.PI) * 1.1 - (k >= 1 ? 0 : 0);
        sg.position.set(x, y, z + k * 2.2);
        if (k > 0 && k - dt / 0.7 <= 0) puffs.emit(tmp.v.set(sx, baseY + 0.12, sz), { count: 18, speed: [0.4, 1.4], vy: [0.2, 0.9], size: [0.2, 0.5] });
      } else {
        sg.position.set(x, y, z);
      }
      // idle life: breathing bob, head looks round, a flipper wave now and then, tail wiggle, shifting weight
      if (t > r.nextLook) {
        r.nextLook = t + 1.6 + ((Math.sin(t * 12.9 + r.ph * 7) + 1) / 2) * 2.6;
        r.headYawTo = Math.sin(t * 3.1 + r.ph * 4.7) * 0.55;
        r.headTilt = Math.sin(t * 5.3 + r.ph) * 0.16;
      }
      r.headYaw = damp(r.headYaw, r.headYawTo, 3, dt);
      if (t > r.nextWave && r.wave < 0 && !post) { r.wave = 0; r.nextWave = t + 6 + ((Math.sin(t * 7.7 + r.ph) + 1) / 2) * 6; }
      if (r.wave >= 0) { r.wave += dt; if (r.wave > WAVE_S) r.wave = -1; }
      if (r.clap >= 0) { r.clap += dt; if (r.clap > CLAP_S) r.clap = -1; }
      if (r.love >= 0) {
        // the Wave pose swap gets the usual snow puff
        if (r.love === 0) puffs.emit(tmp.v.set(sx, baseY + 0.6, sz + 0.2), { count: 10, speed: [0.2, 0.7], vy: [0.1, 0.5], size: [0.15, 0.35], jitter: 0.5 });
        r.love += dt;
        if (r.love > LOVE_SECONDS) r.love = -1;
      }
      if (t > r.nextShift && r.shift < 0) { r.shift = 0; r.nextShift = t + 7 + ((Math.sin(t * 4.1 + r.ph * 3) + 1) / 2) * 6; }
      if (r.shift >= 0) {
        r.shift += dt;
        if (r.shift > 0.18 && r.shift - dt <= 0.18) puffs.emit(tmp.v.set(sx, baseY + 0.1, sz + 0.2), { count: 10, speed: [0.2, 0.7], vy: [0.1, 0.5], size: [0.15, 0.35], jitter: 0.5 });
        if (r.shift > 0.5) r.shift = -1;
      }
      const shiftK = r.shift >= 0 ? Math.sin((r.shift / 0.5) * Math.PI) : 0;
      sg.position.y += shiftK * 0.07;
      sg.rotation.set(0, r.yaw + shiftK * 0.12, Math.sin(t * 0.9 + r.ph) * 0.02);
      const breathe = Math.sin(t * 1.6 + r.ph);
      sg.scale.set(1 + sq * 0.5, (1 + breathe * 0.012) * (1 - sq), 1 + sq * 0.5);

      // pose: the posed models are swapped in (0.15 s dithered cross-fade) instead of bending
      // the flippers: the winner holds up both flippers (victory), the podium claps, an idle seal waves
      // now and then (and on drop-in), a friend claps on Ready; the rest sulk with the head down
      const role = e?.role ?? 'idle';
      const posed = launch >= 0 ? null
        : r.love >= 0 ? 'wave' // throwing a heart
        : role === 'winner' ? 'victory'
        : role === 'cheer' || r.clap >= 0 ? 'clap'
        : r.wave >= 0 && role === 'idle' ? 'wave' : null;
      const posedOn = posed ? r.seal.showPose(posed) : (r.seal.showPose(null), false);
      r.seal.updatePose(dt, lowLod && farSpot(i));
      if (r.loveSpawn) {
        // the heart leaves the raised flipper of this seal's Wave model (reference units, mapped onto it)
        r.seal.group.updateMatrixWorld(true);
        hearts.spawn(r.seal.group.matrixWorld, fitOf(r.seal.hero.geometry, 'stand'));
        r.loveSpawn = false;
      }
      mix.reset();
      if (posedOn || role !== 'winner') mix.add(POSES.sit, 1);
      else mix.add(POSES.celebrate, 1); // fallback while the posed models load
      if (launch >= 0) mix.add(POSES.ready, Math.min(1, launch * 2));
      const b = r.seal.bones;
      mix.apply(b);
      // breathing, head bob and tilts: bones while standing; while a posed model shows the bones stay at
      // rest (cosmetics stay on the head) and the same life moves the whole model instead
      const look = role === 'winner' ? 0.4 : 1;
      if (posedOn) {
        sg.rotation.y += r.headYaw * look * 0.35;
        sg.rotation.z += r.headTilt * 0.4 + Math.sin(t * 2.4 + r.ph) * 0.03;
        if (posed === 'clap') sg.position.y += Math.max(0, Math.sin(t * 5 + r.ph)) * 0.06;
      } else {
        b.chest.rotation.x += breathe * 0.03;
        b.head.rotation.y += r.headYaw * look;
        b.head.rotation.z += r.headTilt;
        b.tail.rotation.y += Math.sin(t * 7 + r.ph) * 0.12 * (0.4 + 0.6 * Math.max(0, Math.sin(t * 0.7 + r.ph)));
        b.tailTip.rotation.y += Math.sin(t * 7 + r.ph + 1) * 0.16 * Math.max(0, Math.sin(t * 0.7 + r.ph));
      }
      if (role === 'cheer') sg.position.y += Math.max(0, Math.sin(t * 5 + r.ph)) * 0.08;
      if (role === 'sulk') {
        // slumped: head down and turned away a little (no flipper bending)
        b.head.rotation.x += 0.42;
        b.head.rotation.y += 0.25;
        b.chest.rotation.x += 0.18;
      }
      if (role === 'winner') {
        // both flippers are up (victory): the trophy stands on its gold pedestal beside the winner
        const tx = x + Math.cos(r.yaw) * TROPHY_SIDE + Math.sin(r.yaw) * TROPHY_FWD, tz = z - Math.sin(r.yaw) * TROPHY_SIDE + Math.cos(r.yaw) * TROPHY_FWD;
        trophyAt = new Vector3(tx, groundY(tx, tz), tz);
      }
      emotes.apply(i, r.seal, dt, 'trs', mine); // EMOTES: after the seal's transform and pose for this frame
    });
    const tg = trophyRef.current;
    if (tg) {
      tg.visible = !!trophyAt;
      if (trophyAt) tg.position.copy(trophyAt);
    }
  });

  return (
    <group ref={group} name="lobby-seals">
      <group ref={trophyRef} visible={false}>
        <Trophy scale={0.55} pedestal spin={0.6} close={closeOk} />
      </group>
    </group>
  );
}

// ------------------------------------------------------------------ camera, launch, post

function LobbyCamera() {
  const camera = useThree((s) => s.camera) as PerspectiveCamera;
  const width = useThree((s) => s.size.width);
  const look = useMemo(() => new Vector3(), []);
  // two framings: the front row alone (a little closer and lower, looking at the front arc) and all ten;
  // the camera eases between them with the back row's rise
  const frames = useMemo(() => {
    const rem = typeof document !== 'undefined' ? parseFloat(getComputedStyle(document.documentElement).fontSize) || 16 : 16;
    const d = frameDolly(width, rem);
    const all = CAM_LOOK.clone().add(CAM_BASE.clone().sub(CAM_LOOK).multiplyScalar(d));
    const look5 = CAM_LOOK.clone().add(FRONT_LOOK_SHIFT);
    const front = look5.clone().add(CAM_BASE.clone().sub(CAM_LOOK).multiplyScalar(d * FRONT_DOLLY)).add(FRONT_CAM_SHIFT);
    return { all, front, look5 };
  }, [width]);
  const base = useMemo(() => new Vector3(), []);
  const lookBase = useMemo(() => new Vector3(), []);
  // the launch swoop's end pose (fixed points; no allocation per frame)
  const swoop = useMemo(() => ({ pos: new Vector3(-0.4, 8.5, 14.5), look: new Vector3(0, 9, -30) }), []);
  useEffect(() => {
    camera.position.copy(CAM_BASE);
    camera.fov = 50;
    camera.updateProjectionMatrix();
    return () => { camera.fov = 58; camera.updateProjectionMatrix(); };
  }, [camera]);
  useFrame((st) => {
    const t = st.clock.elapsedTime;
    const k = lobbyFx.backRise;
    base.lerpVectors(frames.front, frames.all, k);
    lookBase.lerpVectors(frames.look5, CAM_LOOK, k);
    // slow drift
    camera.position.set(base.x + Math.sin(t * 0.11) * 0.45, base.y + Math.sin(t * 0.17) * 0.12, base.z + Math.sin(t * 0.07) * 0.25);
    look.copy(lookBase);
    look.x += Math.sin(t * 0.09) * 0.15;
    const L = lobbyFx.launch;
    if (L >= 0) {
      // swoop: forward over the pedestals and down toward the snow, like diving into the start pods
      const k = Math.min(1, L / LAUNCH_S);
      const e = k * k * (3 - 2 * k);
      // up and away: rise over the hopping seals and tilt toward the dusk sky
      camera.position.lerp(swoop.pos, e);
      look.lerp(swoop.look, e * e);
    }
    camera.lookAt(look);
  });
  return null;
}

/** Watches the shared countdown; at GO plays the hop-off and swoop, then mounts the race. */
function LaunchDriver() {
  const fired = useRef(false);
  useEffect(() => { lobbyFx.launch = -1; return () => { lobbyFx.launch = -1; }; }, []);
  useFrame((_, dt) => {
    const l = useLobby.getState();
    if (lobbyFx.launch < 0) {
      if (l.phase === 'countdown' && l.countdownAt > 0 && Date.now() >= l.countdownAt) lobbyFx.launch = 0;
      else if (l.phase === 'race' && !fired.current && l.countdownAt > 0 && Date.now() - l.countdownAt < 4000) lobbyFx.launch = 0;
      return;
    }
    lobbyFx.launch += Math.min(dt, 0.05);
    // the loading screen fades in over the end of the swoop; it mounts the race once it covers the lobby
    if (lobbyFx.launch >= LOADING_AT && !fired.current) {
      fired.current = true;
      beginRaceLoading();
    }
  });
  return null;
}

function LobbyPost() {
  const gl = useThree((s) => s.gl);
  const scene = useThree((s) => s.scene);
  const camera = useThree((s) => s.camera);
  const size = useThree((s) => s.size);
  const q = useLookQuality();
  const { composer, dof } = useMemo(() => {
    // quality profile: MSAA tiers add depth of field; Low folds FXAA into the one effect pass (first: it
    // resamples the scene buffer), Medium adds an SMAA pass
    const c = new LookComposer(gl, { frameBufferType: HalfFloatType, multisampling: q.aa === 'msaa' ? q.msaa : 0 });
    c.addPass(new RenderPass(scene, camera));
    let d: DepthOfFieldEffect | null = null;
    if (q.aa === 'msaa') {
      // in focus: both arcs (you at ~9 m, the back arc at ~12.5 m); the plaza's far edge and the hills soften
      d = new DepthOfFieldEffect(camera, { focusDistance: 9.5, focusRange: 8, bokehScale: 2.2, resolutionScale: 0.5 });
      d.target = new Vector3(-0.2, 0.9, -1.6);
      c.addPass(new EffectPass(camera, d));
    }
    c.addPass(new EffectPass(camera,
      ...(q.aa === 'fxaa' ? [new FXAAEffect()] : []),
      ...(q.bloomLevels > 0 ? [new BloomEffect({ luminanceThreshold: 1.0, luminanceSmoothing: 0.2, intensity: 0.85, mipmapBlur: true, radius: 0.7, levels: q.bloomLevels })] : []),
      new ToneMappingEffect({ mode: ToneMappingMode.ACES_FILMIC }),
      new VignetteEffect({ offset: 0.32, darkness: 0.55 }),
    ));
    if (q.aa === 'smaa') c.addPass(new EffectPass(camera, new SMAAEffect({ preset: SMAAPreset.MEDIUM })));
    return { composer: c, dof: d };
  }, [gl, scene, camera, q]);
  // (its shader materials keep their sources' numbers through the race: render/warm.ts holdShaderDisposal)
  useLayoutEffect(() => () => holdShaderDisposal(postMaterials(composer.passes, 9)), [composer]);
  useEffect(() => () => composer.dispose(), [composer]);
  useEffect(() => { composer.setSize(size.width, size.height); }, [composer, size.width, size.height]);
  useFrame((_, dt) => {
    if (dof?.target) dof.target.set(-0.2, 0.9, lobbyFx.launch >= 0 ? -3.5 : -1.6);
    composer.render(dt);
  }, 1);
  return null;
}

// ------------------------------------------------------------------ input: drag / A-D rotate

function SpinInput() {
  const gl = useThree((s) => s.gl);
  useEffect(() => {
    const el = gl.domElement;
    let lastX = 0, lastT = 0;
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      blurActive();
      lobbyFx.dragging = true;
      lobbyFx.yawVel = 0;
      lastX = e.clientX;
      lastT = performance.now();
      el.setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
      if (!lobbyFx.dragging) return;
      const dx = e.clientX - lastX;
      const now = performance.now();
      const d = dx * 0.012;
      lobbyFx.yaw += d;
      lobbyFx.yawVel = d / Math.max(0.008, (now - lastT) / 1000);
      lastX = e.clientX;
      lastT = now;
    };
    const up = (e: PointerEvent) => {
      lobbyFx.dragging = false;
      if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
    };
    const key = (e: KeyboardEvent) => {
      const tgt = e.target as HTMLElement | null;
      if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA')) return;
      if (e.code === 'KeyA' || e.code === 'ArrowLeft') lobbyFx.yawVel = -4.2;
      if (e.code === 'KeyD' || e.code === 'ArrowRight') lobbyFx.yawVel = 4.2;
      // H (send love) and the emote picker's keys: lobby/emotes.ts
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    window.addEventListener('keydown', key);
    el.style.cursor = 'grab';
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      window.removeEventListener('keydown', key);
      el.style.cursor = '';
    };
  }, [gl]);
  return null;
}

// ------------------------------------------------------------------ root

/** Props come from the model library (GLB or stand-in): wait until the lobby's own are loaded. */
function ModelsGate({ children }: { children: React.ReactNode }) {
  useModelsReady(LOBBY_MODELS);
  return <>{children}<TrackPrefetch /></>;
}

/** Once the lobby is up and the pick has settled, get that track ready in the background (again when it changes). */
function TrackPrefetch() {
  const track = useSettledTrack();
  useEffect(() => { if (track) prefetchTrack(track); }, [track]);
  return null;
}

function useSpotEntries(): (SpotEntry | null)[] {
  const s = useLobby();
  return useMemo(() => lobbySpots(s as LobbyState), [s]);
}

/**
 * Seconds after the lobby's seals appear before the programs held through the race are let go when no race prep
 * did it first (RacePrep lets them go once it has the next race's programs again).
 */
const PIN_RELEASE_S = 20;

export function LobbyScene() {
  const entries = useSpotEntries();
  const view = useLobby((s) => s.view);
  // the geometry and canvas textures the lobby's layers made are freed when it unmounts (render/sceneSweep.ts)
  useSceneSweep();
  const gl = useThree((s) => s.gl);
  // the programs alive when the lobby unmounts (its own and the race's) are kept through the race (a layout cleanup
  // runs before the materials are disposed): the results -> lobby return finds the lobby's compiled, and the
  // lobby's race prep the race's. They are let go once that prep has its programs again (RacePrep), or after
  // PIN_RELEASE_S without one
  const lobbyScene = useThree((s) => s.scene);
  useLayoutEffect(() => () => { holdLobbyPins(pinPrograms(gl)); holdShaderDisposal(sceneMaterials(lobbyScene)); }, [gl, lobbyScene]);
  const pinAt = useRef(0);
  useFrame((st) => {
    if (pinAt.current < 0 || !lobbyFx.drawn) return;
    if (!pinAt.current) pinAt.current = st.clock.elapsedTime;
    else if (st.clock.elapsedTime - pinAt.current > PIN_RELEASE_S) { pinAt.current = -1; releaseLobbyPins(); }
  });
  const camera = useThree((s) => s.camera);
  // debug hook for screenshots and tests; frameInfo() = draw calls and triangles of one whole frame (all passes)
  useEffect(() => {
    const frameInfo = () => new Promise<{ calls: number; triangles: number }>((done) => {
      const info = gl.info;
      const auto = info.autoReset;
      info.autoReset = false;
      info.reset();
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const r = { calls: info.render.calls, triangles: info.render.triangles };
        info.autoReset = auto;
        done(r);
      }));
    });
    (window as unknown as Record<string, unknown>).__sealLobby = { fx: lobbyFx, state: () => useLobby.getState(), loading: useLoading, demo: demoLobby, demoMove, addPlayer: demoAdd, frameInfo,
      // the race now on screen: its seat count (humans + the bots the host picked)
      raceSeats: () => getRunner()?.seats ?? null,
      // a pedestal's top on screen (CSS px), for click tests
      spotScreen: (i: number) => {
        const [x, , z] = SPOTS[i]!;
        const v = new Vector3(x, groundY(x, z) + spotHeight(i, false), z).project(camera);
        const r = gl.domElement.getBoundingClientRect();
        return { x: r.left + ((v.x + 1) / 2) * r.width, y: r.top + ((1 - v.y) / 2) * r.height };
      } };
  }, [gl, camera]);
  return (
    <>
      <LobbyLights />
      <SkyDome preset={DUSK_SKY} />
      <Suspense fallback={null}>
        <BackdropRings preset={DUSK_SKY} ext={EXT} />
      </Suspense>
      <Snowfall preset={DUSK_SKY} />
      <Ground />
      <Suspense fallback={null}>
        <ModelsGate><Dressing /></ModelsGate>
      </Suspense>
      <Pedestals entries={entries} />
      <Suspense fallback={null}>
        <LobbySeals entries={entries} />
      </Suspense>
      <LobbyTags entries={entries} post={view === 'post'} />
      <LobbyCamera />
      <LaunchDriver />
      <SpinInput />
      <LobbyPost />
    </>
  );
}

