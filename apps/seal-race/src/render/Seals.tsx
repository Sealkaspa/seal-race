/**
 * Every seal in the race (up to the sim's SEATS, 10).
 *
 * Normally each seal is the final seal (public/models/seal.glb,
 * skinned at build time; seal/rig.ts: one shared geometry + material, one
 * small skeleton per seal) posed from the sim's `anim` with the C-sheet poses
 * (seal/poses.ts), blended smoothly. The ~16k-triangle hero mesh is drawn for
 * the player and the nearest few seals (HERO_SEALS, within the LOD distance);
 * every other seal draws the ~5k-triangle far mesh with the same skeleton
 * and material.
 * Only the nearest few cast a sun shadow. If the GLB is missing or fails to load, the code-built
 * stand-in (sealModel.ts: body, flipper, tail parts) is drawn instanced and
 * posed by the small transform rig below, as before.
 *
 * Racers use the dedicated slide seal (seal/slide.ts: no skeleton,
 * every racing motion is a transform plus a flipper paddle in the shader).
 * The standing seal is used in the pods (start screen, countdown), on the
 * podium and for the victory poses: at GO each seal hops off its pod and
 * swaps to the slide seal at the top of the hop, hidden by a snow puff, and
 * at the finish it swaps back the same way. Seal Train links draw a sagging
 * teal tow rope. If seal-slide.glb is missing, racers use the standing seal
 * tipped onto its belly (poses.ts) as before.
 *
 * Each frame: interpolated sim state (distance, lane) -> track spline -> a
 * shared transform chain (root on the track frame -> pose: hop, bump shove,
 * spin roll -> body: lean, wobble, squash and stretch) -> bones (rigged) or
 * part matrices (stand-in).
 */
import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import {
  AdditiveBlending, CanvasTexture, CircleGeometry, CylinderGeometry, DynamicDrawUsage, InstancedMesh, Matrix4, MeshBasicMaterial, Object3D, SphereGeometry,
  Quaternion, Sprite, SpriteMaterial, Vector3,
} from 'three';
import type { BufferAttribute, Group, Mesh, Texture } from 'three';
import { FLIPPER_PIVOT_X, FLIPPER_PIVOT_Y, FLIPPER_PIVOT_Z, TAIL_PIVOT_Y, TAIL_PIVOT_Z } from './sealModel';
import { getModel } from './models/ModelLibrary';
import { PLACEHOLDERS } from './models/placeholders';
import { createSeal, useSealAsset } from './seal/rig';
import type { SealInstance, SealPose } from './seal/rig';
import { POSES, PoseMix, fitPoses } from './seal/poses';
import { THROW_SWAP, createSlideSeal, registerSlideSeats, slideMatrix, slideMotion, useSlideAsset } from './seal/slide';
import type { SlideInstance } from './seal/slide';
import { preloadItems, wearOnSeal, wearOnSlide } from './seal/cosmetics';
import { demoLoadout } from './seal/wearDemo';
import { useRaceEmotes } from './seal/raceEmotes'; // EMOTES
import { useLobby } from '../lobby/store';
import type { WearValues } from './seal/cosmetics';
import { PuffPool } from './props/SnowPuffs';
import { MAT } from './look/materials';
import { RAMP_HALF_LEN, rampTop } from './props/glacier';
import { MEGA_RAMP, megaRampTop, megaRampWidth } from './props/megaRamp';
import { itemLateral, itemS } from './Items';
import { HOP_PEAK, hopLift, hopObstacles, sealLift } from './hopClear';
import { profile } from './look/quality';
import { LANE_W, ROUTE_BASE, branchAtS, frameAt, lateralOfLane, makeFrame } from './trackPath';
import type { TrackPath } from './trackPath';
import { frameShared, startLayoutLateral } from './shared';
import { lineup, lineupMotion, lineupPose, yawFrame } from './FinishLineup';
import type { LineupOut } from './FinishLineup';
import { BOT_LABEL, PLAYER_SEAT } from '../game/loop';
import { BODY_COLOR_HEX } from '@kasseal/seal-race-net';
import type { RaceRunner } from '../game/loop';
import type { Loadout } from '@kasseal/seal-race-net';

/**
 * A seat's look: the room's loadout in networked races; offline (practice, no room) the local player's seat wears
 * what they wear in the lobby and Shop (owned or tried-on items, as the Shop allowed); bots keep the ?wear demo.
 */
function lookOf(runner: RaceRunner, seat: number): Loadout | null {
  return runner.loadoutOf(seat) ?? (runner.isBotSeat(seat) ? null : useLobby.getState().myLoadout) ?? demoLoadout(seat);
}
import { COUNTDOWN_TICKS, RULES, TICK_HZ, trainMeter } from '../game/sim';
import type { SealAnim } from '../game/sim';
import { useUi } from '../store';
import type { ColorRepresentation } from 'three';

/** Seal slots (the sim races at most SEATS = 10; 16 slots leave room and cost nothing while hidden). */
const N = 16;
/** Neck items (scarf, chain) are hidden on seals farther than this from the camera (cosmetics spec). */
const COSMETIC_NECK_HIDE = 40;

/** Rivals closer than this to the camera are hidden (the chase camera sits ~3 m behind the player). */
const NEAR_CAM_HIDE = 2.3;
/** At most this many nameplates at once; the nearest win. */
const MAX_LABELS = 6;
const LABEL_RANGE = 55;
/**
 * Beyond this camera distance a seal is always drawn with the far mesh (~5k tris instead of ~16k;
 * same skeleton, same textured material, so it still reads as the final seal at mid range).
 */
const LOD_DIST_HIGH = 60;
const LOD_DIST_MEDIUM = 30;
/** At most this many seals draw the hero mesh: the player plus the nearest others (nearest to the camera). */
const HERO_SEALS_HIGH = 6;
const HERO_SEALS_MEDIUM = 4;
/** Boost face blends in and out over about this long (seconds). */
const FACE_BLEND = 0.15;
/** GO: seals hop off their pods over this long (s); the swap to the slide seal happens at the top. */
const GO_HOP = 0.62;
const GO_HOP_H = 0.85;
/** Seal Train tow rope: segments per rope, radius (m). */
const ROPE_SEG = 10;
/** The player's own slide seal draws its CLOSE tier (30k tris) within this camera distance (m). */
const SLIDE_CLOSE_DIST = 12;
const ROPE_R = 0.028;
/** Seals that cast a real shadow on High: the player plus the nearest few near the player (the shadow box is ~28 m). */
const SHADOW_CASTERS = 4;
const SHADOW_RANGE = 16;
/** Far (LOD) seals re-pose their skeleton every Nth frame only. */
const FAR_POSE_EVERY = 3;
/**
 * Test switch: the old seal path (LOD at 40 m, every seal casts, no culling, every seal posed every
 * frame) for before/after timing. `?perfbaseline=1` starts with it on; `__lookFx.baseline(on)` flips it.
 */
export const sealPerf = { baseline: typeof location !== 'undefined' && location.search.includes('perfbaseline=1') };

/**
 * Player colours and skins: a body tint per seat (only the teal body is
 * recoloured; face, eyes and belly keep their paint). null = the model's own
 * teal. `?skins=1` gives the rivals a demo palette.
 */
const sealTints: (ColorRepresentation | null)[] = Array.from({ length: 16 }, () => null);
export function setSealTint(seat: number, color: ColorRepresentation | null): void {
  if (seat >= 0 && seat < sealTints.length) sealTints[seat] = color;
}
if (typeof location !== 'undefined' && location.search.includes('skins=1')) {
  const demo = ['#ff8a5c', '#9b7bff', '#ffd25c', '#ff6fa8', '#5cb8ff', '#7be07b', '#c9a27a', '#e8eef2'];
  for (let i = 1; i < sealTints.length; i++) sealTints[i] = demo[(i - 1) % demo.length]!;
}

/** Pose weights blended per seat (order matters only for readability). */
const W_KEYS = ['sit', 'lie', 'boost', 'ready', 'dive', 'victory', 'celebrate', 'bump', 'spin', 'train'] as const;
type WKey = (typeof W_KEYS)[number];

interface Rig {
  root: Object3D;
  pose: Object3D;
  body: Object3D;
  flipL: Object3D;
  flipR: Object3D;
  tail: Object3D;
  // smoothed pose parameters, so anim switches blend instead of popping
  upright: number;
  stretch: number;
  lean: number;
  roll: number;
  squash: number;
  wave: number;
  /** rigged seals: smoothed pose weights, and when the current anim started */
  w: Record<WKey, number>;
  anim: SealAnim | '';
  animT: number;
  /** time not yet applied to the pose weights (far seals pose every few frames) */
  poseDt: number;
  /** boost face, smoothed (0..1) */
  face: number;
  /** drawn as the slide seal this frame (else the standing one) */
  slide: boolean;
  /** slide motion state, smoothed */
  bank: number;
  spinW: number;
  dive: number;
  train: number;
  /** Ramp ride: air progress at the lip (-1 = not yet), the belly height there, the eased pitch and last height. */
  lipA: number;
  /** Ramp trick: the air fraction when it began (-1 = none), and the roll it started from. */
  trickA: number;
  trickRoll: number;
  /** Trick spins by style: flips pitch, corkscrews yaw (radians, 0 outside a trick). */
  trickPitch: number;
  trickYaw: number;
  /** Mega ramp ride: sideways pull toward the ramp's ice channel while riding up it, eased back in the air. */
  rampPull: number;
  /** Ramp landing: when it landed (race seconds, -9 none) and how hard (0..1). */
  landT: number;
  landK: number;
  /** Airborne last frame (to catch a hop's landing). */
  wasAir: boolean;
  lipH: number;
  rampPitch: number;
  rampPrevH: number;
  rampPrevS: number;
  /** A ramp flight's arc scale, latched at take-off (a faster launch flies longer and higher). */
  airK: number;
}

/** The centre lateral of the mega ramp whose run-up the seal is on (within its width), or null. */
function megaRampCentre(ramps: RampSpot[], s: number, lat: number): number | null {
  for (const r of ramps) {
    if (!r.mega) continue;
    const d = s - r.s;
    if (d < -MEGA_RAMP.len || d > 0.5 || Math.abs(lat - r.lat) > r.w / 2) continue;
    return r.lat;
  }
  return null;
}

/** The ramp kicker's surface under a seal (its belly rides it), 0 off every ramp. */
type RampSpot = { s: number; lat: number; mega: boolean; w: number };
const RAMP_LIP_D = (0.84 * 2 - 1) * RAMP_HALF_LEN;
function rampUnder(ramps: RampSpot[], s: number, lat: number): { h: number; d: number; mega: boolean } {
  for (const r of ramps) {
    const d = s - r.s;
    if (r.mega) {
      // the mega ramp: d from -len (run-up start) to 0 (the lip, where the sim lifts off), 4 m wide
      if (d < -MEGA_RAMP.len || d > 0) continue;
      const x = Math.abs(lat - r.lat);
      if (x > r.w / 2 + 0.3) continue;
      const side = x < r.w / 2 - 0.3 ? 1 : 1 - (x - (r.w / 2 - 0.3)) / 0.6;
      return { h: megaRampTop(d) * side, d, mega: true };
    }
    if (d < -RAMP_HALF_LEN || d > RAMP_HALF_LEN) continue;
    const x = Math.abs(lat - r.lat);
    if (x > 1.4) continue;
    // full height across the 2 m wide top, the sides melt down to the ground
    const side = x < 1 ? 1 : 1 - (x - 1) / 0.4;
    return { h: rampTop((d + RAMP_HALF_LEN) / (2 * RAMP_HALF_LEN)) * side, d, mega: false };
  }
  return { h: 0, d: -99, mega: false };
}

function makeRig(): Rig {
  const root = new Object3D();
  const pose = new Object3D();
  const body = new Object3D();
  const flipL = new Object3D();
  const flipR = new Object3D();
  const tail = new Object3D();
  root.add(pose);
  pose.add(body);
  body.add(flipL, flipR, tail);
  flipL.position.set(FLIPPER_PIVOT_X, FLIPPER_PIVOT_Y, FLIPPER_PIVOT_Z);
  flipR.position.set(-FLIPPER_PIVOT_X, FLIPPER_PIVOT_Y, FLIPPER_PIVOT_Z);
  tail.position.set(0, TAIL_PIVOT_Y, TAIL_PIVOT_Z);
  body.rotation.order = 'YXZ';
  const w = Object.fromEntries(W_KEYS.map((k) => [k, k === 'ready' ? 1 : 0])) as Record<WKey, number>;
  return { root, pose, body, flipL, flipR, tail, upright: 0.8, stretch: 0, lean: 0, roll: 0, squash: 0, wave: 0, w, anim: '', animT: 0, poseDt: 0, face: 0, slide: false, bank: 0, spinW: 0, dive: 0, train: 0, lipA: -1, lipH: 0, rampPitch: 0, rampPrevH: 0, rampPrevS: 0, trickA: -1, trickRoll: 0, trickPitch: 0, trickYaw: 0, landT: -9, landK: 0, wasAir: false, rampPull: 0, airK: 1 };
}

function labelTexture(text: string, bg: string, fg: string, w = 192): CanvasTexture {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = 48;
  const g = c.getContext('2d')!;
  g.fillStyle = bg;
  g.beginPath();
  g.roundRect(4, 4, w - 8, 40, 18);
  g.fill();
  g.fillStyle = fg;
  g.font = '800 24px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, w / 2, 26);
  const t = new CanvasTexture(c);
  t.anisotropy = 4;
  return t;
}

function blobTexture(): CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const gr = g.createRadialGradient(32, 32, 2, 32, 32, 31);
  gr.addColorStop(0, 'rgba(40,70,110,0.55)');
  gr.addColorStop(0.6, 'rgba(40,70,110,0.25)');
  gr.addColorStop(1, 'rgba(40,70,110,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 64, 64);
  return new CanvasTexture(c);
}

/**
 * Boost aura: an additive fresnel shell, clear in the middle and glowing at
 * the rim, so the seal inside stays solid and saturated (a flat translucent
 * sphere over the seal washed it out).
 */
function auraMaterial(): MeshBasicMaterial {
  const m = new MeshBasicMaterial({ color: '#2fe3cc', transparent: true, opacity: 0.9, depthWrite: false, blending: AdditiveBlending });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vAuraN;\nvarying vec3 vAuraV;')
      .replace('#include <project_vertex>', `#include <project_vertex>
        vec3 an = normal;
        #ifdef USE_INSTANCING
          an = mat3(instanceMatrix) * an;
        #endif
        vAuraN = normalize(normalMatrix * an);
        vAuraV = -mvPosition.xyz;`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vAuraN;\nvarying vec3 vAuraV;')
      .replace('#include <opaque_fragment>', `float auraF = pow(1.0 - abs(dot(normalize(vAuraN), normalize(vAuraV))), 2.6);
        outgoingLight *= auraF; diffuseColor.a *= auraF;
        #include <opaque_fragment>`);
  };
  m.customProgramCacheKey = () => 'seal-aura-fresnel';
  return m;
}

const damp = (a: number, b: number, k: number, dt: number) => a + (b - a) * (1 - Math.exp(-k * dt));

export function Seals({ runner }: { runner: RaceRunner }) {
  const groupRef = useRef<Group>(null);
  const labelsRef = useRef<Group>(null);

  const asset = useSealAsset();
  const sealsRigged = useMemo<SealInstance[] | null>(() => {
    if (!asset) return null;
    // ground every pose once (measured on a fresh seal at the origin)
    const fit = createSeal(asset);
    fitPoses(fit);
    fit.dispose();
    return Array.from({ length: N }, () => createSeal(asset));
  }, [asset]);

  const slideAsset = useSlideAsset();
  const slides = useMemo<SlideInstance[] | null>(() => (asset && slideAsset ? Array.from({ length: N }, () => createSlideSeal(slideAsset)) : null), [asset, slideAsset]);

  // fallback: the code-built stand-in, drawn instanced (never a rigid GLB)
  const meshes = useMemo(() => {
    if (sealsRigged) return [];
    const lib = getModel('seal');
    const parts = lib.source === 'glb' ? PLACEHOLDERS['seal']!() : lib.parts;
    return parts.map((p) => {
      const m = new InstancedMesh(p.geometry, p.material, p.name === 'flipper' ? N * 2 : N);
      m.instanceMatrix.setUsage(DynamicDrawUsage);
      m.frustumCulled = false;
      m.castShadow = true;
      return { role: p.name ?? 'body', mesh: m };
    });
  }, [sealsRigged]);

  const extras = useMemo(() => {
    const shadow = new InstancedMesh(new CircleGeometry(0.75, 20).rotateX(-Math.PI / 2),
      new MeshBasicMaterial({ map: blobTexture(), transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 }), N);
    const aura = new InstancedMesh(new SphereGeometry(1, 24, 16), auraMaterial(), N);
    for (const m of [shadow, aura]) { m.instanceMatrix.setUsage(DynamicDrawUsage); m.frustumCulled = false; }
    shadow.renderOrder = 1;
    aura.renderOrder = 5;
    // Seal Train tow ropes: thin glowing teal segments (unlit, blooms a little)
    const rope = new InstancedMesh(new CylinderGeometry(1, 1, 1, 6, 1, true), MAT.glowTeal, N * ROPE_SEG);
    rope.userData.roadCheckSkip = true; // in the lane by design (road overlap check)
    rope.instanceMatrix.setUsage(DynamicDrawUsage);
    rope.frustumCulled = false;
    // snow puffs that hide the model swaps (GO hop, finish)
    const puffs = new PuffPool(24, 30, { color: '#ffffff', rim: '#9fb9d9', alpha: 1 });
    return { shadow, aura, rope, puffs };
  }, []);

  const rigs = useMemo(() => Array.from({ length: N }, makeRig), []);
  // EMOTES: Heart / Fish Snack / Coin Flip on finished seals (the lineup, the podium)
  const emotes = useRaceEmotes(runner);
  const mix = useMemo(() => new PoseMix(), []);
  const podLat = useMemo(() => startLayoutLateral(runner.config.track, runner.config.seed, runner.seats), [runner]);
  const ramps = useMemo<RampSpot[]>(() => runner.config.track.items.filter((i) => i.kind === 'ramp' || i.kind === 'mega-ramp').map((i) => ({ s: itemS(i), lat: itemLateral(i), mega: i.kind === 'mega-ramp', w: megaRampWidth(i.lanes.length, LANE_W) })), [runner]);
  const hopObs = useMemo(() => hopObstacles(runner.config.track.items, (id) => runner.moverIndex(id)), [runner]);
  // nameplates: YOU for the local seal, the player's name for other humans (networked races),
  // TEST BOT only for bot seats. PLAYER_SEAT is a live binding, read here when the race mounts.
  const labels = useMemo(() => {
    const bot = new SpriteMaterial({ map: labelTexture(BOT_LABEL, 'rgba(11,31,46,0.72)', '#cfe9f2'), depthWrite: false, transparent: true });
    const you = new SpriteMaterial({ map: labelTexture('YOU', 'rgba(11,31,46,0.92)', '#7ff0e0', 128), depthWrite: false, transparent: true });
    return Array.from({ length: N }, (_, seat) => {
      let s: Sprite;
      if (seat === PLAYER_SEAT) { s = new Sprite(you.clone()); s.userData.w = 0.8; }
      else if (seat >= runner.seats || runner.isBotSeat(seat)) { s = new Sprite(bot.clone()); s.userData.w = 1.2; }
      else {
        const name = runner.seatName(seat).slice(0, 16);
        const w = Math.min(320, Math.max(128, 40 + name.length * 15));
        s = new Sprite(new SpriteMaterial({ map: labelTexture(name, 'rgba(11,31,46,0.86)', '#ffe2a8', w), depthWrite: false, transparent: true }));
        s.userData.w = 1.2 * (w / 192);
      }
      s.renderOrder = 10;
      return s;
    });
  }, [runner]);

  // shop wearables (fitted files): each racer's head / neck / body items, loaded when the race mounts
  const wear = useMemo<WearValues[]>(() => Array.from({ length: N }, (_, seat) => {
    const lo = seat < runner.seats ? lookOf(runner, seat) : null;
    const v = { head: lo?.head, neck: lo?.neck, face: lo?.face, body: lo?.body };
    preloadItems(v, 'slide');
    return v;
  }), [runner]);

  // player colours: a human's loadout body colour tints the teal body (never the face or belly);
  // seats without a loadout (offline, bots) keep whatever tint they had (null, or the ?skins=1 demo)
  useEffect(() => {
    for (let seat = 0; seat < runner.seats; seat++) {
      const lo = lookOf(runner, seat);
      if (!lo) continue;
      const hex = BODY_COLOR_HEX[lo.bodyColor];
      setSealTint(seat, lo.bodyColor === 'teal' || !hex ? null : hex);
    }
  }, [runner]);

  // free what this mount made on the GPU when it unmounts (race end, the lobby's off-screen copy):
  // bone textures, cloned seal materials, label and blob canvases, the extras' own buffers
  useEffect(() => () => { for (const s of sealsRigged ?? []) s.dispose(); }, [sealsRigged]);
  useEffect(() => () => { for (const s of slides ?? []) s.dispose(); }, [slides]);
  // SEAL: the snowball throw pose. On the sim's 'throw' event the thrower's slide seal swaps to the
  // throw model for THROW_SWAP s (screen-door cross-fade); the seats are registered so the snowball
  // visuals (props/Interactions.tsx) can start at the raised flipper
  useEffect(() => {
    registerSlideSeats(slides);
    const off = runner.onEvents((events) => {
      for (const e of events as readonly { type: string; seat?: number }[]) if (e.type === 'throw' && e.seat !== undefined) slides?.[e.seat]?.throwFor(THROW_SWAP);
    });
    return () => { off(); registerSlideSeats(null); };
  }, [runner, slides]);
  useEffect(() => () => { for (const m of meshes) m.mesh.dispose(); }, [meshes]);
  useEffect(() => () => {
    for (const m of [extras.shadow, extras.aura, extras.rope]) {
      m.dispose();
      m.geometry.dispose();
    }
    const sm = extras.shadow.material as MeshBasicMaterial;
    sm.map?.dispose();
    sm.dispose();
    (extras.aura.material as MeshBasicMaterial).dispose();
    extras.puffs.dispose();
  }, [extras]);
  useEffect(() => () => {
    const maps = new Set<Texture>();
    for (const l of labels) {
      if (l.material.map) maps.add(l.material.map);
      l.material.dispose();
    }
    for (const t of maps) t.dispose();
  }, [labels]);

  useEffect(() => {
    const g = groupRef.current;
    const lg = labelsRef.current;
    if (!g || !lg) return;
    for (const m of meshes) g.add(m.mesh);
    for (const s of sealsRigged ?? []) { s.group.matrixAutoUpdate = false; g.add(s.group); }
    for (const s of slides ?? []) { s.group.matrixAutoUpdate = false; s.group.visible = false; g.add(s.group); }
    g.add(extras.shadow, extras.aura, extras.rope, extras.puffs.points);
    for (const l of labels) lg.add(l);
    return () => {
      for (const m of meshes) g.remove(m.mesh);
      for (const s of sealsRigged ?? []) g.remove(s.group);
      for (const s of slides ?? []) g.remove(s.group);
      g.remove(extras.shadow, extras.aura, extras.rope, extras.puffs.points);
      for (const l of labels) lg.remove(l);
    };
  }, [meshes, sealsRigged, slides, extras, labels]);

  const tmp = useMemo(() => ({
    f: makeFrame(), m: new Matrix4(), v: new Vector3(), s: new Vector3(), basis: new Matrix4(), zero: new Matrix4().makeScale(0, 0, 0),
    left: new Vector3(), proj: new Vector3(), cand: [] as { seat: number; dist: number }[], placed: [] as { x: number; y: number }[],
    target: Object.fromEntries(W_KEYS.map((k) => [k, 0])) as Record<WKey, number>,
    frame: 0, near: [] as { seat: number; d: number }[],
    /** hero (near) mesh per seat, chosen at the end of the previous frame */
    hero: new Uint8Array(N).fill(1), camD: new Float32Array(N), order: Array.from({ length: N }, (_, i) => i),
    f2: makeFrame(), local: new Matrix4(), motion: slideMotion(), a: new Vector3(), b: new Vector3(), c: new Vector3(), d: new Vector3(),
    up: new Vector3(0, 1, 0), q: new Quaternion(), slideOn: new Uint8Array(N), puffs: 0, slideMesh: [] as (Mesh | undefined)[],
    lu: { s: 0, lat: 0, yaw: 0, v: 0, arrived: false } as LineupOut,
  }), []);

  useFrame((state, dtRaw) => {
    const path = frameShared.path;
    if (!path) return;
    const dt = Math.min(dtRaw, 0.1);
    const alpha = frameShared.alpha;
    const t = state.clock.elapsedTime;
    const st = runner.state;
    const sinceStart = (st.tick - COUNTDOWN_TICKS) / TICK_HZ;
    // pods -> lanes: seals sit in their pods during the countdown, then glide
    // into their sim lane over ~1.2 s after GO (presentation only)
    const k0 = Math.min(1, Math.max(0, sinceStart / 1.2));
    const podBlend = st.phase === 'countdown' ? 0 : k0 * k0 * (3 - 2 * k0);
    const raceTime = runner.time;
    const cam = state.camera;
    const ui = useUi.getState();
    const results = ui.screen === 'results';
    emotes.update(dt, cam); // EMOTES
    // quality profile: LOD distance, hero count, shadow casters, far re-pose rate, CLOSE tier (look/profile.ts)
    const P = profile();
    const lodDist = sealPerf.baseline ? 40 : P.sealLodDist;
    tmp.frame++;
    tmp.puffs = 0;
    tmp.cand.length = 0;
    tmp.near.length = 0;

    for (let seat = 0; seat < N; seat++) {
      const rig = rigs[seat]!;
      const label = labels[seat]!;
      const rs = sealsRigged?.[seat];
      if (seat >= runner.seats) {
        for (const { role, mesh } of meshes) {
          if (role === 'flipper') { mesh.setMatrixAt(seat * 2, tmp.zero); mesh.setMatrixAt(seat * 2 + 1, tmp.zero); } else mesh.setMatrixAt(seat, tmp.zero);
        }
        if (rs) rs.group.visible = false;
        const sl = slides?.[seat];
        if (sl) sl.group.visible = false;
        tmp.slideOn[seat] = 0;
        extras.shadow.setMatrixAt(seat, tmp.zero);
        extras.aura.setMatrixAt(seat, tmp.zero);
        label.visible = false;
        continue;
      }
      let sM = runner.sAt(seat, alpha);
      const laneF = runner.laneAt(seat, alpha);
      let lat = podLat[seat]! + (lateralOfLane(laneF) - podLat[seat]!) * podBlend;
      const sealSt = st.seals[seat]!;
      // on a mega ramp's run-up the seal rides the ice channel in its middle (a seal in the ramp's outer lane rode the
      // gold side rail); in the air it eases back to its lane
      const centre = sealSt.airTicks > 0 ? null : megaRampCentre(ramps, sM, lat);
      rig.rampPull = damp(rig.rampPull, centre === null ? 0 : (centre - lat) * 0.75, centre === null ? 4 : 9, dt);
      lat += rig.rampPull;
      let anim: SealAnim = runner.anim(seat);
      // finish lineup: a finisher slides from the line to its own pad (by place), then poses there;
      // until it arrives it keeps the slide seal and its racing motion
      const lu = tmp.lu;
      const inLineup = ui.screen !== 'start' && lineupMotion(runner, seat, sM, lat, (sealSt.v * TICK_HZ) / 1000, t, lu);
      if (inLineup) {
        sM = lu.s;
        lat = lu.lat;
        if (!lu.arrived) anim = 'slide';
      }
      const f = frameAt(path, sM, tmp.f);
      if (inLineup) yawFrame(f, lu.yaw);
      const ph = seat * 1.37;
      if (anim !== rig.anim) { rig.anim = anim; rig.animT = t; }
      const inAnim = t - rig.animT;

      rig.root.position.copy(f.p).addScaledVector(f.r, lat);
      tmp.left.copy(f.r).negate();
      tmp.basis.makeBasis(tmp.left, f.u, f.t);
      rig.root.quaternion.setFromRotationMatrix(tmp.basis);

      const o = seat * 3;
      frameShared.pos[o] = rig.root.position.x; frameShared.pos[o + 1] = rig.root.position.y; frameShared.pos[o + 2] = rig.root.position.z;
      frameShared.fwd[o] = f.t.x; frameShared.fwd[o + 1] = f.t.y; frameShared.fwd[o + 2] = f.t.z;
      frameShared.up[o] = f.u.x; frameShared.up[o + 1] = f.u.y; frameShared.up[o + 2] = f.u.z;
      frameShared.right[o] = f.r.x; frameShared.right[o + 1] = f.r.y; frameShared.right[o + 2] = f.r.z;
      frameShared.s[seat] = sM;
      frameShared.lat[seat] = lat;
      frameShared.speed[seat] = inLineup ? lu.v : (sealSt.v * TICK_HZ) / 1000;

      // ---- shared procedural motion ----
      const upright = anim === 'ready' ? 0.72 : anim === 'victory' ? 0.85 : 0;
      const sinceBump = raceTime - runner.lastBump[seat]!;
      const bumpPulse = sinceBump >= 0 && sinceBump < 0.4 ? Math.sin((sinceBump / 0.4) * Math.PI) : 0;
      const laneDir = Math.sign(sealSt.lane - sealSt.laneFrom);
      const boosting = anim === 'boost';
      rig.upright = damp(rig.upright, upright, 8, dt);
      rig.stretch = damp(rig.stretch, boosting ? 1 : 0, 10, dt);
      rig.lean = damp(rig.lean, laneDir * 0.2, 12, dt);
      rig.squash = damp(rig.squash, bumpPulse, 25, dt);
      rig.wave = damp(rig.wave, anim === 'victory' ? 1 : 0, 6, dt);
      // spin-out: a full barrel roll around the travel axis while stunned
      if (anim === 'spin') rig.roll += dt * 13;
      else rig.roll = damp(rig.roll, Math.round(rig.roll / (Math.PI * 2)) * Math.PI * 2, 7, dt);

      // airborne off a ramp: the sim counts airTicks down from AIR_TICKS
      // the sim lifts off at the ramp's middle (its item s): the belly rides the kicker's surface up to the lip,
      // then flies a smooth arc from the lip height that lands when the sim's air time ends
      const airMax = sealSt.airMax > 0 ? sealSt.airMax : RULES.AIR_TICKS;
      const megaAir = !sealSt.hopAir && airMax >= RULES.MEGA_AIR_TICKS;
      const air = sealSt.airTicks > 0 ? 1 - (sealSt.airTicks - alpha) / airMax : -1;
      const under = rampUnder(ramps, sM, lat);
      let rampHop = under.h;
      if (air >= 0) {
        const a = Math.min(1, air);
        // off a mega ramp the seal leaves from its lip (the sim lifts off there) and flies a much higher arc
        if (megaAir && rig.lipA < 0) { rig.lipA = a; rig.lipH = MEGA_RAMP.lip; }
        // a faster launch flies longer (the sim's rampAir): its arc rises with it, latched at take-off
        if (!rig.wasAir) rig.airK = sealSt.hopAir ? 1 : Math.min(1.35, Math.max(1, airMax / (megaAir ? RULES.MEGA_AIR_TICKS : RULES.AIR_TICKS)));
        // a hop (Space) is a small arc (HOP_PEAK), lifted over whatever it jumps (hopClear.ts)
        const peak = (megaAir ? MEGA_RAMP.lip + 1.6 : sealSt.hopAir ? HOP_PEAK : 1.55) * rig.airK;
        if (!megaAir && under.h > 0 && under.d < RAMP_LIP_D) { rampHop = under.h; rig.lipA = a; rig.lipH = under.h; }
        else if (rig.lipA >= 0 && rig.lipA < 1) {
          const u = Math.min(1, (a - rig.lipA) / (1 - rig.lipA));
          // normal ramps peak about 1.55 m over the road (it clears the ice block just past the ramp)
          rampHop = Math.max(under.h, rig.lipH * (1 - u) + Math.sin(u * Math.PI) * (peak - rig.lipH * 0.5));
        } else rampHop = Math.max(under.h, Math.sin(a * Math.PI) * peak);
        if (sealSt.hopAir) {
          // over an obstacle the belly clears its top; over another seal too, eased out before the landing
          rampHop = Math.max(rampHop, hopLift(hopObs, sM, lat, (i) => lateralOfLane(runner.moverLane(i, alpha))));
          const fade = Math.min(1, (1 - a) / 0.3, a / 0.15);
          for (let o = 0; o < runner.seats && fade > 0; o++) {
            if (o === seat || st.seals[o]!.airTicks > 0) continue;
            rampHop = Math.max(rampHop, sealLift(sM, lat, frameShared.s[o]!, frameShared.lat[o]!) * fade);
          }
        }
      } else {
        // just landed: a squash on impact that rebounds into a stretch (harder off a mega ramp)
        if (rig.lipA >= 0) { rig.landT = raceTime; rig.landK = rig.lipH > 2 ? 1 : 0.6; }
        else if (rig.wasAir) { rig.landT = raceTime; rig.landK = 0.35; } // a hop lands with a small squash
        rig.lipA = -1;
      }
      // a trick: one full spin over its spin time (sealSt.trickTicks of trickDur); a combo spins each trick in turn
      if (air >= 0 && sealSt.trickTicks > 0 && sealSt.trickDur > 0) {
        if (rig.trickA !== sealSt.combo + sealSt.trick * 10) { rig.trickA = sealSt.combo + sealSt.trick * 10; rig.trickRoll = Math.round(rig.roll / (Math.PI * 2)) * Math.PI * 2; }
        const u = Math.min(1, Math.max(0, 1 - (sealSt.trickTicks - alpha) / sealSt.trickDur));
        const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
        // the style (sealSt.trickKind): 0 barrel roll, 1/2 corkscrew left/right, 3 backflip, 4 front flip
        const turn = e * Math.PI * 2;
        const kind = sealSt.trickKind;
        if (kind === 3 || kind === 4) { rig.trickPitch = kind === 3 ? -turn : turn; rig.trickYaw = 0; }
        else if (kind === 1 || kind === 2) { rig.trickYaw = kind === 1 ? turn : -turn; rig.trickPitch = 0; rig.roll = rig.trickRoll + Math.sin(e * Math.PI) * 0.5 * (kind === 1 ? -1 : 1); }
        else { rig.roll = rig.trickRoll + turn; rig.trickPitch = 0; rig.trickYaw = 0; }
      } else {
        if (air < 0) rig.trickA = -1;
        rig.trickPitch = 0; rig.trickYaw = 0;
      }
      // pitch with the ride: nose up the kicker and on the rise, nose down to the landing (eased)
      const dsR = sM - rig.rampPrevS;
      const slopeR = dsR > 0.005 && dsR < 3 ? (rampHop - rig.rampPrevH) / dsR : 0;
      rig.rampPrevH = rampHop; rig.rampPrevS = sM;
      rig.rampPitch = damp(rig.rampPitch, rampHop > 0.01 ? -Math.max(-0.45, Math.min(0.55, Math.atan(slopeR))) : 0, 10, dt);
      frameShared.hop[seat] = rampHop;
      let hop = rampHop;
      const sliding = anim === 'slide' || anim === 'boost';
      if (sliding) hop += Math.abs(Math.sin(t * 8 + ph)) * (rs ? 0.02 : 0.035); // belly bob
      if (anim === 'spin') hop += Math.abs(Math.sin(t * 6 + ph)) * 0.3;
      if (anim === 'victory') hop += Math.abs(Math.sin(t * 5.5 + ph)) * 0.18;
      if (anim === 'ready') hop += Math.abs(Math.sin(t * 2.6 + ph)) * (rs ? 0.015 : 0.035);
      rig.wasAir = air >= 0;
      // a hop tips the nose up a little on the way up and down on the way in
      const hopPitch = air >= 0 && sealSt.hopAir ? -Math.sin(Math.min(1, air) * Math.PI * 2) * 0.18 : 0;
      // the slide seal follows the dive branch's own frames (they drop under the lake and come back up), so it
      // must NOT also be sunk: sunk 0.9 m below the tube floor for the whole dive it was hidden under it
      const diveB = anim === 'dive' ? branchAtS(path, sM) : null;
      const sink = anim === 'dive' && !(slides?.[seat] && diveB) ? -0.35 : 0;
      // GO: every racer hops off its pod; the slide seal takes over at the top of the hop
      const goHop = st.phase !== 'countdown' && ui.screen !== 'start' && sinceStart >= 0 && sinceStart < GO_HOP ? sinceStart / GO_HOP : -1;
      if (goHop >= 0) hop += Math.sin(goHop * Math.PI) * GO_HOP_H;

      const bumpDir = runner.bumpDir[seat] || 1;
      rig.pose.position.set(-bumpDir * rig.squash * 0.25, hop + sink, 0);
      rig.pose.rotation.set(0, -bumpDir * rig.squash * 0.35, rig.roll);

      const u = rig.upright;
      const wobble = sliding ? Math.sin(t * 7 + ph) * 0.04 : 0;
      const sq = rig.squash * 0.22;

      const ss = rs ? slides?.[seat] : undefined;
      // slide seal while racing; the standing seal in the pods, up to the top of the GO hop, and from the finish on
      const wantSlide = !!ss && ui.screen !== 'start' && st.phase !== 'countdown' && anim !== 'victory' && !(goHop >= 0 && goHop < 0.5);
      if (wantSlide !== rig.slide) {
        rig.slide = wantSlide;
        // a snow puff hides the swap
        if (ss && ui.screen !== 'start') tmp.puffs++, extras.puffs.emit(tmp.a.copy(rig.root.position).addScaledVector(f.u, 0.4 + hop), { count: 20, speed: [0.5, 1.7], vy: [-0.3, 1.0], size: [0.3, 0.7], jitter: 0.7 });
      }
      tmp.slideOn[seat] = rig.slide ? 1 : 0;

      if (rs && ss && rig.slide) {
        // ---- slide seal: the whole racing motion is a transform (seal/slide.ts) on top of the pose
        rs.group.visible = false;
        rs.showPose(null);
        ss.group.visible = true;
        // the pose carries the bump shove, hops and hop pitch; the spin-out is a Y spin in slideMatrix
        rig.pose.rotation.set(hopPitch * 0.8 + rig.rampPitch + rig.trickPitch, -bumpDir * rig.squash * 0.35 + rig.trickYaw, 0);
        rig.body.position.set(0, 0, 0);
        rig.body.rotation.set(0, 0, 0);
        rig.body.scale.set(1, 1, 1);
        rig.root.updateMatrixWorld(true);
        // lean into turns: signed curvature from the track frames 3 m apart (+ = turning left)
        const f2 = frameAt(path, sM + 3, tmp.f2);
        const kTurn = tmp.c.crossVectors(f.t, f2.t).dot(f.u) / 3;
        const v = frameShared.speed[seat]!;
        rig.bank = damp(rig.bank, Math.max(-0.24, Math.min(0.24, -kTurn * v * v / 9.8 * 0.8)), 4, dt);
        rig.spinW = damp(rig.spinW, anim === 'spin' ? 1 : 0, 6, dt);
        // dive: nose down through the hole (first ~5 m of the branch), level swimming in the tube, nose up
        // over the last ~6 m as it resurfaces; off the branch (no route info) the old full dive
        let diveTarget = anim === 'dive' ? 1 : 0;
        if (diveB) {
          const l = sM - diveB.id * ROUTE_BASE;
          diveTarget = 0.85 * (1 - Math.min(1, Math.max(0, l / 5))) - 0.7 * Math.min(1, Math.max(0, (l - (diveB.length - 6)) / 6));
        }
        rig.dive = damp(rig.dive, diveTarget, 6, dt);
        rig.train = damp(rig.train, sealSt.trainWith >= 0 ? 1 : 0, 5, dt);
        rig.face = damp(rig.face, boosting ? 1 : 0, 3 / FACE_BLEND, dt);
        const mo = tmp.motion;
        mo.t = t; mo.ph = ph; mo.speed = Math.min(1, v / 30);
        mo.bank = rig.bank; mo.roll = rig.lean; mo.boost = rig.stretch; mo.squash = rig.squash;
        mo.spin = rig.roll; mo.spinW = rig.spinW; mo.dive = rig.dive; mo.train = rig.train;
        const sinceLand = raceTime - rig.landT;
        mo.land = sinceLand >= 0 && sinceLand < 0.6 ? rig.landK * Math.exp(-sinceLand * 7) * Math.cos(sinceLand * 24) : 0;
        slideMatrix(mo, tmp.local, ss.flap);
        ss.group.matrix.multiplyMatrices(rig.pose.matrixWorld, tmp.local);
        ss.group.matrixWorldNeedsUpdate = true;
        emotes.apply(seat, null, dt, 'matrix'); // EMOTES: none on a racing seal
        ss.setTint(sealTints[seat] ?? null);
        ss.setFace(rig.face);

        const camDist = cam.position.distanceTo(rig.root.position);
        tmp.camD[seat] = camDist;
        wearOnSlide(ss, wear[seat]!, camDist > COSMETIC_NECK_HIDE);
        const far = !!ss.lod && (sealPerf.baseline ? camDist > lodDist : !tmp.hero[seat]);
        // a rival right under the close chase camera would fill the screen: hide it until it is clear
        const underCam = seat !== PLAYER_SEAT && camDist < NEAR_CAM_HIDE;
        // the player's own seal up close draws the 30k CLOSE tier (loaded lazily; the 16k hero until then)
        const shownMesh = ss.setDetail(far, seat === PLAYER_SEAT && camDist < SLIDE_CLOSE_DIST && !sealPerf.baseline && P.closeModels);
        ss.group.visible = !underCam;
        shownMesh.castShadow = sealPerf.baseline;
        tmp.slideMesh[seat] = shownMesh;
        if (!sealPerf.baseline && !far) {
          const p0 = PLAYER_SEAT * 3;
          const dx = rig.root.position.x - frameShared.pos[p0]!, dy = rig.root.position.y - frameShared.pos[p0 + 1]!, dz = rig.root.position.z - frameShared.pos[p0 + 2]!;
          const dp = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (seat === PLAYER_SEAT || dp < SHADOW_RANGE) tmp.near.push({ seat, d: seat === PLAYER_SEAT ? -1 : dp });
        }
      } else if (rs) {
        if (ss) { ss.group.visible = false; ss.hero.castShadow = false; }
        // goggles sit on the forehead in the pods, pull down over the eyes at GO and go back up once the seal has
        // finished (the lineup and podium are outside the race: cosmetics.ts wornValue)
        wearOnSeal(rs, wear[seat]!, cam.position.distanceTo(rig.root.position) > COSMETIC_NECK_HIDE, ui.screen !== 'start' && st.phase !== 'countdown' && sealSt.finishTick < 0);
        // ---- rigged seal: body transform carries lean, hop pitch, squash/stretch; bones carry the pose
        rig.body.position.set(0, 0, 0);
        rig.body.rotation.set(hopPitch * 0.8, 0, -rig.lean + wobble);
        rig.body.scale.set((1 - rig.stretch * 0.05) * (1 + sq), (1 - rig.stretch * 0.05) * (1 - sq), (1 + rig.stretch * 0.1) * (1 - sq * 0.4));
        rig.root.updateMatrixWorld(true);
        rs.group.matrix.copy(rig.body.matrixWorld);
        rs.group.matrixWorldNeedsUpdate = true;
        rs.group.visible = true;

        const camDist = cam.position.distanceTo(rig.root.position);
        tmp.camD[seat] = camDist;
        const far = !!rs.lod && (sealPerf.baseline ? camDist > lodDist : !tmp.hero[seat]);
        rs.setTint(sealTints[seat] ?? null);
        rs.hero.visible = !far;
        if (rs.lod) rs.lod.visible = far;
        // finish (the trophy shot): the posed models, swapped in by a short cross-fade (no flipper
        // skinning): the winner throws both flippers up, the podium and the front half clap, the rest
        // slump; the skinned poses are only the fallback while the posed models load
        const placed = st.order.indexOf(seat);
        // the lineup: the podium throws its flippers up, the rest clap or wave (no slumped seals on the pads)
        const finishPose: SealPose | null = anim === 'victory' && ui.screen !== 'start' && placed >= 0
          ? emotes.heartOn(seat) ? 'wave' // EMOTES: the Heart is thrown from the Wave pose
          : inLineup ? lineupPose(lineup.slot[seat]!)
          : placed === 0 ? 'victory' : placed < Math.max(3, Math.ceil(runner.seats / 2)) ? 'clap' : null : null;
        // the results / podium view: the top three draw the CLOSE tier (loaded lazily)
        rs.setClose(results && placed >= 0 && placed < 3 && P.closeModels);
        const posedOn = finishPose ? rs.showPose(finishPose) : (rs.showPose(null), false);
        const slumped = anim === 'victory' && placed >= 0 && !finishPose;
        rig.poseDt += dt;
        const poseNow = sealPerf.baseline || !far || (tmp.frame + seat) % P.sealReposeEvery === 0;
        if (poseNow) {
        const pdt = Math.min(rig.poseDt, 0.2);
        rig.poseDt = 0;
        // target pose weights from the anim
        const tg = tmp.target;
        for (const k of W_KEYS) tg[k] = 0;
        const finishedAt = st.order.indexOf(seat);
        // start screen (and a lobby): the model's own sitting pose, as delivered
        if (ui.screen === 'start') tg.sit = 1;
        else if (anim === 'ready') tg.ready = 1;
        // podium: upright; the winner throws its flippers up, the others clap
        else if (anim === 'victory') { if (posedOn || slumped) tg.sit = 1; else if (finishedAt === 0 || seat % 2 === 0) tg.victory = 1; else tg.celebrate = 1; }
        else if (anim === 'dive') { const k = Math.min(1, inAnim / 0.6); tg.dive = 1 - k; tg.lie = k; }
        else if (anim === 'spin') tg.spin = 1;
        else if (boosting) tg.boost = 1;
        // Seal Train: towing behind the seal ahead, flippers reaching forward
        else if (sealSt.trainWith >= 0) tg.train = 1;
        else tg.lie = 1;
        if (bumpPulse > 0 || anim === 'bump') { const b = Math.max(bumpPulse, anim === 'bump' ? 0.6 : 0); tg.bump = b; for (const k of W_KEYS) if (k !== 'bump') tg[k] *= 1 - b; }
        // victory/celebrate stand up slower than the racing poses change
        const rate = anim === 'victory' ? 4 : 9;
        for (const k of W_KEYS) rig.w[k] = damp(rig.w[k], tg[k], k === 'bump' ? 18 : rate, pdt);

        mix.reset();
        for (const k of W_KEYS) mix.add(POSES[k], rig.w[k], k === 'bump' && bumpDir < 0);
        const b = rs.bones;
        mix.apply(b);
        // boost face (C4b): narrowed, determined eyes while boosting (and on a super boost),
        // in and out over ~FACE_BLEND seconds
        rig.face = damp(rig.face, boosting && ui.screen !== 'start' ? 1 : 0, 3 / FACE_BLEND, pdt);
        rs.setFace(rig.face);
        // overlays: breathing, flipper paddles, tail sway (sideways only: the tail stays flat), waving and clapping
        const slideW = rig.w.lie + rig.w.boost + rig.w.train;
        b.tail.rotation.y += Math.sin(t * 9 + ph) * 0.08 * slideW;
        b.tailTip.rotation.y += Math.sin(t * 9 + ph + 1) * 0.1 * slideW;
        const paddle = Math.sin(t * 6 + ph) * 0.12 * rig.w.lie;
        b['flipper.L'].rotation.x += paddle;
        b['flipper.R'].rotation.x -= paddle;
        b.head.rotation.x += Math.sin(t * 2.6 + ph) * 0.04 * rig.w.ready + Math.sin(t * 8 + ph) * 0.02 * slideW;
        b.chest.rotation.x += Math.sin(t * 1.7 + ph) * 0.025 * rig.w.sit;
        // the head turns into a lane change (and glances round while boosting), so the
        // chase camera sees the face; a lane change to the right (+lane) turns it right
        const racing = slideW + rig.w.bump + rig.w.spin;
        b.head.rotation.y += (-rig.lean * 2.2 + Math.sin(t * 1.3 + ph) * 0.22 * rig.face) * Math.min(1, racing);
        const wave = Math.sin(t * 9 + ph) * 0.35 * rig.w.victory;
        b['flipper.L'].rotation.z += wave;
        b['flipper.R'].rotation.z += wave;
        const clap = (0.5 + 0.5 * Math.sin(t * 14 + ph)) * 0.35 * rig.w.celebrate;
        b['flipper.L'].rotation.z -= clap;
        b['flipper.R'].rotation.z += clap;
        b.head.rotation.z += Math.sin(t * 3 + ph) * 0.08 * (rig.w.victory + rig.w.celebrate);
        if (slumped) { b.head.rotation.x += 0.4; b.head.rotation.y += 0.2; b.chest.rotation.x += 0.15; }
        }
        // posed models: whole-model life only (a little sway; the hop comes from the pose transform)
        if (posedOn) rs.group.matrix.multiply(tmp.m.makeRotationZ(Math.sin(t * 2.2 + ph) * 0.05));
        // shadow candidates: near the player (only the hero mesh ever casts)
        rs.hero.castShadow = sealPerf.baseline;
        rs.hero.frustumCulled = !sealPerf.baseline;
        if (rs.lod) rs.lod.frustumCulled = !sealPerf.baseline;
        rs.updatePose(dt, far);
        emotes.apply(seat, rs, dt, 'matrix', seat === PLAYER_SEAT); // EMOTES: after the pose, on its socket_face
        if (!sealPerf.baseline && !far) {
          const p0 = PLAYER_SEAT * 3;
          const dx = rig.root.position.x - frameShared.pos[p0]!, dy = rig.root.position.y - frameShared.pos[p0 + 1]!, dz = rig.root.position.z - frameShared.pos[p0 + 2]!;
          const dp = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (seat === PLAYER_SEAT || dp < SHADOW_RANGE) tmp.near.push({ seat, d: seat === PLAYER_SEAT ? -1 : dp });
        }
      } else {
        // ---- stand-in: transform rig for body / flippers / tail
        rig.body.position.set(0, u * 0.5, -u * 0.15);
        rig.body.rotation.set(-u * 1.12 + (anim === 'dive' ? 0.5 : 0) + rig.stretch * 0.06 + hopPitch, 0, -rig.lean + wobble);
        const crouch = anim === 'ready' ? 1 - Math.abs(Math.sin(t * 2.6 + ph)) * 0.04 : 1;
        rig.body.scale.set((1 - rig.stretch * 0.08) * (1 + sq), crouch * (1 - rig.stretch * 0.08) * (1 - sq), (1 + rig.stretch * 0.18) * (1 - sq * 0.4));

        const flap = anim === 'slide' ? Math.sin(t * 6 + ph) * 0.08 : 0;
        const spread = 0.3 + u * 0.3 + (anim === 'spin' ? 0.9 : 0) - rig.stretch * 0.15;
        const raise = rig.wave * (1.0 + Math.sin(t * 9 + ph) * 0.4);
        rig.flipL.rotation.set(raise + flap, -spread, -0.35 + u * 0.2);
        rig.flipR.rotation.set(raise - flap, spread, 0.35 - u * 0.2);
        rig.tail.rotation.set(u * 1.12 + (sliding ? Math.sin(t * 9 + ph) * 0.12 : 0) - 0.08, 0, 0);

        rig.root.updateMatrixWorld(true);
        const partRig = meshes.some((m) => m.role === 'flipper');
        for (const { role, mesh } of meshes) {
          if (role === 'flipper') {
            mesh.setMatrixAt(seat * 2, rig.flipL.matrixWorld);
            mesh.setMatrixAt(seat * 2 + 1, rig.flipR.matrixWorld);
          } else if (role === 'tail' && partRig) mesh.setMatrixAt(seat, rig.tail.matrixWorld);
          else mesh.setMatrixAt(seat, rig.body.matrixWorld);
        }
      }

      // contact shadow on the snow, shrinking when airborne
      const sh = 1 / (1 + hop * 1.2);
      tmp.m.compose(tmp.v.copy(rig.root.position).addScaledVector(f.u, 0.02), rig.root.quaternion, tmp.s.set(sh * 0.9, 1, sh * 1.35));
      extras.shadow.setMatrixAt(seat, tmp.m);

      if (rig.stretch > 0.05) {
        const a = rig.stretch * (1 + Math.sin(t * 20) * 0.06);
        // the rigged seal lies centred on its origin and is a little larger than the stand-in
        tmp.v.set(0, rs ? 0.3 : 0.35, rs ? 0 : -0.1).applyMatrix4(rig.body.matrixWorld);
        tmp.m.compose(tmp.v, rig.root.quaternion, rs ? tmp.s.set(0.66 * a, 0.5 * a, 1.2 * a) : tmp.s.set(0.55 * a, 0.44 * a, 1.1 * a));
        extras.aura.setMatrixAt(seat, tmp.m);
      } else extras.aura.setMatrixAt(seat, tmp.zero);

      // nameplate candidates: in front of the camera, within range
      label.visible = false;
      label.position.copy(rig.root.position).addScaledVector(f.u, 1.35 + hop + u * 0.5);
      const dist = cam.position.distanceTo(rig.root.position);
      const showYou = seat === PLAYER_SEAT && st.phase === 'countdown';
      // a seal on its lineup pad shows its place tag instead (FinishLineup.tsx)
      if (!results && dist > 4 && dist < LABEL_RANGE && (seat !== PLAYER_SEAT || showYou) && !(inLineup && lu.arrived)) {
        tmp.proj.copy(label.position).project(cam);
        if (tmp.proj.z < 1 && Math.abs(tmp.proj.x) < 1.1 && Math.abs(tmp.proj.y) < 1.1) tmp.cand.push({ seat, dist });
      }
    }

    // nameplates: nearest first, capped, and skipped when they would overlap
    // a nearer one on screen (bunched-up seals show one label, not a stack)
    tmp.cand.sort((a, b) => a.dist - b.dist);
    tmp.placed.length = 0;
    let shown = 0;
    for (const c of tmp.cand) {
      if (shown >= MAX_LABELS) break;
      const label = labels[c.seat]!;
      tmp.proj.copy(label.position).project(cam);
      const sx = tmp.proj.x * state.size.width * 0.5, sy = tmp.proj.y * state.size.height * 0.5;
      if (tmp.placed.some((p) => Math.abs(p.x - sx) < 70 && Math.abs(p.y - sy) < 24)) continue;
      tmp.placed.push({ x: sx, y: sy });
      // roughly constant on-screen size, small when close
      const k = Math.min(2.6, Math.max(0.35, c.dist / 16));
      label.scale.set(label.userData.w * 0.8 * k, 0.32 * k, 1);
      (label.material as SpriteMaterial).opacity = Math.min(1, (LABEL_RANGE - c.dist) / 12);
      label.visible = true;
      shown++;
    }

    if (sealsRigged) {
      // hero mesh for next frame: the player (within range) plus the nearest others within the LOD distance
      const heroN = P.heroSeals;
      tmp.order.sort((a, b) => tmp.camD[a]! - tmp.camD[b]!);
      tmp.hero.fill(0);
      let used = 0;
      if (tmp.camD[PLAYER_SEAT]! <= lodDist) { tmp.hero[PLAYER_SEAT] = 1; used++; }
      for (const seat of tmp.order) {
        if (used >= heroN || tmp.camD[seat]! > lodDist) break;
        if (seat >= runner.seats || tmp.hero[seat]) continue;
        tmp.hero[seat] = 1;
        used++;
      }
    }

    if (sealsRigged && !sealPerf.baseline) {
      tmp.near.sort((a, b) => a.d - b.d);
      for (let i = 0; i < Math.min(P.shadowMap > 0 ? P.shadowCasters : SHADOW_CASTERS, tmp.near.length); i++) {
        const seat = tmp.near[i]!.seat;
        const sl = slides?.[seat];
        if (sl && tmp.slideOn[seat]) (tmp.slideMesh[seat] ?? sl.hero).castShadow = true;
        else sealsRigged[seat]!.hero.castShadow = true;
      }
    }

    for (const { mesh } of meshes) mesh.instanceMatrix.needsUpdate = true;
    extras.shadow.instanceMatrix.needsUpdate = true;
    extras.aura.instanceMatrix.needsUpdate = true;

    // Seal Train tow ropes: from the towing seal's nose to the tail of the seal ahead, sagging
    for (let seat = 0; seat < N; seat++) {
      const lead = seat < runner.seats ? st.seals[seat]!.trainWith : -1;
      const w = lead >= 0 && tmp.slideOn[seat] && tmp.slideOn[lead] ? rigs[seat]!.train : 0;
      for (let k = 0; k < ROPE_SEG; k++) {
        if (w < 0.05) { extras.rope.setMatrixAt(seat * ROPE_SEG + k, tmp.zero); continue; }
        const o = seat * 3, l = lead * 3;
        const ax = frameShared.pos[o]! + frameShared.fwd[o]! * 0.8 + frameShared.up[o]! * 0.28;
        const ay = frameShared.pos[o + 1]! + frameShared.fwd[o + 1]! * 0.8 + frameShared.up[o + 1]! * 0.28;
        const az = frameShared.pos[o + 2]! + frameShared.fwd[o + 2]! * 0.8 + frameShared.up[o + 2]! * 0.28;
        const bx = frameShared.pos[l]! - frameShared.fwd[l]! * 0.8 + frameShared.up[l]! * 0.3;
        const by = frameShared.pos[l + 1]! - frameShared.fwd[l + 1]! * 0.8 + frameShared.up[l + 1]! * 0.3;
        const bz = frameShared.pos[l + 2]! - frameShared.fwd[l + 2]! * 0.8 + frameShared.up[l + 2]! * 0.3;
        const span = Math.hypot(bx - ax, by - ay, bz - az);
        const sag = 0.1 + span * 0.05;
        const pt = (u: number, out: Vector3) => out.set(ax + (bx - ax) * u, ay + (by - ay) * u - sag * 4 * u * (1 - u), az + (bz - az) * u);
        pt(k / ROPE_SEG, tmp.a);
        pt((k + 1) / ROPE_SEG, tmp.b);
        tmp.d.subVectors(tmp.b, tmp.a);
        const len = tmp.d.length();
        tmp.q.setFromUnitVectors(tmp.up, tmp.d.divideScalar(len || 1));
        tmp.c.addVectors(tmp.a, tmp.b).multiplyScalar(0.5);
        // brighter (thicker, so the glow blooms more) as the link meter fills
        const glow = 1 + trainMeter(st.seals[seat]!) / 800;
        tmp.m.compose(tmp.c, tmp.q, tmp.s.set(ROPE_R * w * glow, len * 1.04, ROPE_R * w * glow));
        extras.rope.setMatrixAt(seat * ROPE_SEG + k, tmp.m);
      }
    }
    extras.rope.instanceMatrix.needsUpdate = true;
    extras.puffs.setViewport(state.size.height, state.gl.getPixelRatio());
    // the pool uploads only the last puff's range; when the whole field swaps at once (GO), upload it all
    if (tmp.puffs > 1) {
      for (const at of Object.values(extras.puffs.points.geometry.attributes)) { (at as BufferAttribute).clearUpdateRanges(); at.needsUpdate = true; }
    }
  }, -1);

  return (
    <group>
      <group ref={groupRef} />
      <group ref={labelsRef} />
      <primitive object={emotes.group} />
    </group>
  );
}
