/**
 * The per-seat pickups, drawn for the player's own seat
 * only: the sim keeps a taken coin or catch-up fish for everyone else, so what
 * one seal takes never vanishes for another.
 *
 *  - Kaspa coins (TrackDef.coins): the coin model ('kaspa-coin', its
 *    `-lod1` beyond COIN_LOD_DIST), standing upright and bobbing, its face
 *    turned to the camera with a gentle wobble so the K reads; the K glows
 *    against the teal face and a darker rim, and a glint sweeps the rim now
 *    and then (shader terms, no extra draw). A coin the player takes pops up and shrinks away; coins already
 *    taken are not drawn. Air coins hang high over a ramp's landing.
 *  - Catch-up fish (TrackDef.catchupFish): extra gold fish, the same model and
 *    gold look as the regular fish (props/FishItems.tsx), shown while the
 *    player's catch-up level reaches their tier. They pop in when the level
 *    rises and shrink away when it falls back or when taken.
 *
 * Cost: one InstancedMesh per model and range (coin hero + coin LOD, fish hero
 * + fish LOD); on LOW one each (the LOW coin file keeps the 2.4k hero, so the K reads), only
 * the instances in view are written, and none beyond SHOW_DIST.
 */
import { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import { Group, InstancedBufferAttribute, InstancedMesh, Matrix4, Quaternion, Vector3 } from 'three';
import type { BufferGeometry, Material, MeshStandardMaterial } from 'three';
import { Color } from 'three';
import { frameAt, lateralOfLane, makeFrame, routeS } from '../trackPath';
import type { TrackPath } from '../trackPath';
import { getModel } from '../models/ModelLibrary';
import { profile } from '../look/quality';
import { FISH_HOVER, FISH_LOD_DIST, FISH_SIZE_GOLD, goldFrom } from './FishItems';
import { PLAYER_SEAT } from '../../game/loop';
import type { RaceRunner } from '../../game/loop';
import { catchupVisible, pickupTaken } from '../../game/sim';
import type { SeatPickup } from '../../game/sim';

/** Pickups farther than this from the camera are not drawn (as the fish). */
const SHOW_DIST = 75;
/** Coin height on the track, metres (the model is 1 unit tall, base at 0). */
export const COIN_SIZE = 0.63;
/** Height of the coin's centre above the snow; air coins hang over a ramp's landing near the seal's flight peak. */
export const COIN_HOVER = 0.64;
export const COIN_AIR_HOVER = 1.35;
/** Beyond this the coins use the 354-tri LOD (Medium: 16 m; times the tier's lodScale). */
export const COIN_LOD_DIST = 24;
const POP_S = 0.32;
const SHOW_S = 0.35;
const UP = new Vector3(0, 1, 0);

/**
 * Test hook (dev only), for stills and checks: `window.__pickupsTest.level = 0..5` draws the catch-up fish
 * as if the player had that level (null = the sim's level); `.drawn` counts what was drawn last frame.
 */
interface PickupsTest { level: number | null; drawn: { coins: number; fish: number } }
const TEST: PickupsTest | null = import.meta.env.DEV && typeof window !== 'undefined'
  ? ((window as unknown as { __pickupsTest?: PickupsTest }).__pickupsTest ??= { level: null, drawn: { coins: 0, fish: 0 } })
  : null;

/** Shared glint clock for every coin material. */
const GLINT_TIME = { value: 0 };

const coinMats = new WeakMap<Material, Material>();
/**
 * The coin's look: the GLB's own textured material (teal face, gold rim, the
 * K), a soft teal glow so it reads in the shade, and a short white-gold glint
 * that passes each coin every few seconds at its own phase (aPhase).
 */
export function coinMaterial(src: Material): Material {
  const hit = coinMats.get(src);
  if (hit) return hit;
  const s = src as MeshStandardMaterial;
  const m = s.clone();
  m.name = 'kaspa-coin';
  // the K must read at race distance: it glows white-teal against the face and a darker gold rim (shader below)
  m.emissive = new Color('#2fb8a8');
  m.emissiveMap = s.map ?? null;
  m.emissiveIntensity = 0.22;
  m.roughness = Math.min(m.roughness, 0.45);
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uGlintTime = GLINT_TIME;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aPhase;\nvarying float vPhase;\nvarying vec3 vGlintN;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvPhase = aPhase;\nvGlintN = normalize(normalMatrix * objectNormal);');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uGlintTime;\nvarying float vPhase;\nvarying vec3 vGlintN;')
      .replace(
        '#include <map_fragment>',
        '#include <map_fragment>\n' +
          // the K is printed deep navy on the teal face: it is lit up white-teal (below); the gold rim is kept darker
          'float coinLum = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));\n' +
          'float coinK = 1.0 - smoothstep(0.07, 0.17, coinLum);\n' +
          'float coinRim = smoothstep(0.12, 0.32, diffuseColor.r - diffuseColor.b);\n' +
          'diffuseColor.rgb = mix(diffuseColor.rgb * mix(1.0, 0.62, coinRim), vec3(0.9, 1.0, 0.97), coinK);',
      )
      .replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\n' +
          'totalEmissiveRadiance = totalEmissiveRadiance * (1.0 - coinK) * (1.0 - coinRim) + vec3(0.75, 1.0, 0.95) * coinK * 1.5;\n' +
          // a soft glint every ~3.7 s per coin, on the face and rim, never over the K
          'float glint = pow(max(0.0, sin(uGlintTime * 1.7 + vPhase * 6.2831)), 60.0);\n' +
          'totalEmissiveRadiance += vec3(1.0, 0.93, 0.75) * glint * (0.2 + 0.35 * abs(vGlintN.z)) * (1.0 - coinK);',
      );
  };
  m.customProgramCacheKey = () => 'kaspa-coin-glint-v6';
  coinMats.set(src, m);
  return m;
}

interface Spot {
  readonly p: SeatPickup;
  readonly base: Matrix4;
  /** base inverse (the camera in the coin's frame, to turn its face to the camera). */
  readonly inv: Matrix4;
  readonly pos: Vector3;
  readonly ph: number;
}

function placeAll(path: TrackPath, list: readonly SeatPickup[], hover: (p: SeatPickup) => number): Spot[] {
  const f = makeFrame();
  return list.map((p) => {
    frameAt(path, routeS(p.route ?? 0, p.s / 1000), f);
    const pos = f.p.clone().addScaledVector(f.r, lateralOfLane(p.lane));
    const q = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(f.r.clone().negate(), f.u, f.t));
    const base = new Matrix4().compose(pos, q, new Vector3(1, 1, 1));
    return { p, base, inv: base.clone().invert(), pos: pos.clone().addScaledVector(f.u, hover(p)), ph: ((p.id * 0.618034) % 1) };
  });
}

/** One InstancedMesh per part of `parts`, with a per-instance aPhase attribute (coins: the glint). */
function meshes(parts: readonly { geometry: BufferGeometry; material: Material }[], mat: (m: Material) => Material, n: number, phase: boolean, group: Group, name: string): InstancedMesh[] {
  return parts.map((part) => {
    let geo = part.geometry;
    if (phase) {
      geo = part.geometry.clone();
      geo.setAttribute('aPhase', new InstancedBufferAttribute(new Float32Array(Math.max(1, n)), 1));
    }
    const m = new InstancedMesh(geo, mat(part.material), Math.max(1, n));
    m.name = name;
    m.count = 0;
    m.frustumCulled = true;
    // collectibles hover in the lanes by design (the road check skips them)
    m.userData.roadCheckSkip = true;
    group.add(m);
    return m;
  });
}

export function SeatPickups({ path, runner }: { path: TrackPath; runner: RaceRunner }) {
  const track = runner.config.track;
  const setup = useMemo(() => {
    const group = new Group();
    group.name = 'seat-pickups';
    group.userData.roadCheckSkip = true;
    const coins = placeAll(path, track.coins ?? [], (p) => (p.air ? COIN_AIR_HOVER : COIN_HOVER));
    const fish = placeAll(path, track.catchupFish ?? [], () => FISH_HOVER);
    const coin = getModel('kaspa-coin');
    const coinLod = getModel('kaspa-coin-lod1');
    const fishM = getModel('fish');
    const fishLod = getModel('fish-lod1');
    const fishGlb = fishM.source === 'glb';
    const coinMat = (m: Material) => (coin.source === 'glb' ? coinMaterial(m) : m);
    const fishMat = (m: Material) => (fishGlb ? goldFrom(m) : m);
    // the far meshes draw the LOD geometry with the hero's material (as the fish do)
    const heroCoinMat = coin.parts[0]?.material;
    const heroFishMat = fishM.parts[0]?.material;
    const out = {
      group, coins, fish,
      coinNear: meshes(coin.parts, coinMat, coins.length, true, group, 'pickup-coin'),
      coinFar: meshes(coinLod.source === 'glb' ? coinLod.parts.map((p) => ({ geometry: p.geometry, material: heroCoinMat ?? p.material })) : coin.parts, coinMat, coins.length, true, group, 'pickup-coin-lod'),
      fishNear: meshes(fishM.parts, fishMat, fish.length, false, group, 'pickup-catchup-fish'),
      fishFar: meshes(fishLod.source === 'glb' && fishGlb ? fishLod.parts.map((p) => ({ geometry: p.geometry, material: heroFishMat ?? p.material })) : fishM.parts, fishMat, fish.length, false, group, 'pickup-catchup-fish-lod'),
      // the procedural fish stand-in is ~0.62 m long: the same size as the GLB's 1 unit
      fishUnit: fishGlb ? 1 : 1 / 0.62,
      // per-item render state: pop start (taken), show start (appeared), hide start (level fell)
      pop: new Map<string, number>(),
      shown: new Map<number, number>(),
      hidden: new Map<number, number>(),
      was: new Map<number, boolean>(),
    };
    return out;
  }, [path, track]);
  useEffect(() => () => {
    for (const m of [...setup.coinNear, ...setup.coinFar]) m.geometry.dispose();
    for (const m of [...setup.coinNear, ...setup.coinFar, ...setup.fishNear, ...setup.fishFar]) m.dispose();
  }, [setup]);

  const clock = useMemo(() => ({ now: 0 }), []);
  useEffect(() => runner.onEvents((events) => {
    for (const ev of events) {
      if (ev.type === 'coin' && ev.seat === PLAYER_SEAT) setup.pop.set(`c${ev.coin}`, clock.now);
      else if (ev.type === 'catchup-fish' && ev.seat === PLAYER_SEAT) setup.pop.set(`f${ev.item}`, clock.now);
    }
  }), [runner, setup, clock]);

  const tmp = useMemo(() => ({ m: new Matrix4(), local: new Matrix4(), q: new Quaternion(), s: new Vector3(), off: new Vector3(), cam: new Vector3(), cl: new Vector3() }), []);

  useFrame((state) => {
    const t = state.clock.elapsedTime;
    clock.now = t;
    GLINT_TIME.value = t;
    const st = runner.state;
    const seat = PLAYER_SEAT;
    const prof = profile();
    // the LOW asset set (textureCap > 0): one draw per kind (the LOW coin file is the hero with small maps)
    const low = prof.textureCap > 0;
    const cam = tmp.cam.copy(state.camera.position);
    const show2 = SHOW_DIST * SHOW_DIST;

    // ---- coins
    {
      const lod = low ? 0 : (prof.lodTable === 'medium' ? 16 : COIN_LOD_DIST) * prof.lodScale;
      let nN = 0, nF = 0;
      const nearPh = setup.coinNear[0]?.geometry.getAttribute('aPhase') as InstancedBufferAttribute | undefined;
      const farPh = setup.coinFar[0]?.geometry.getAttribute('aPhase') as InstancedBufferAttribute | undefined;
      for (const c of setup.coins) {
        const d2 = cam.distanceToSquared(c.pos);
        if (d2 > show2) continue;
        const taken = pickupTaken(st, 'coin', seat, c.p.id);
        const popT = setup.pop.get(`c${c.p.id}`);
        const k = popT === undefined ? -1 : (t - popT) / POP_S;
        if (taken && !(k >= 0 && k < 1)) continue;
        let sc = COIN_SIZE, lift = 0, spinBoost = 0;
        if (k >= 0 && k < 1) {
          // pop: a quick punch up, then shrink away as it rises and whirls
          sc *= k < 0.25 ? 1 + 0.5 * Math.sin((k / 0.25) * Math.PI * 0.5) : 1.5 * (1 - (k - 0.25) / 0.75) ** 2;
          lift = k * 0.9;
          spinBoost = k * 14;
        }
        const bob = Math.sin(t * 2.4 + c.ph * 6.28) * 0.05;
        const hov = (c.p.air ? COIN_AIR_HOVER : COIN_HOVER) - COIN_SIZE / 2;
        tmp.off.set(0, hov + bob + lift, 0);
        // the face turns toward the camera with a gentle wobble (a full spin showed the edge half the time)
        tmp.cl.copy(cam).applyMatrix4(c.inv);
        const yaw = Math.atan2(tmp.cl.x, tmp.cl.z) + Math.sin(t * 1.7 + c.ph * 6.28) * 0.35;
        tmp.q.setFromAxisAngle(UP, yaw + spinBoost);
        tmp.s.setScalar(sc);
        tmp.local.compose(tmp.off, tmp.q, tmp.s);
        tmp.m.copy(c.base).multiply(tmp.local);
        if (!low && d2 < lod * lod) {
          for (const mesh of setup.coinNear) mesh.setMatrixAt(nN, tmp.m);
          nearPh?.setX(nN, c.ph);
          nN++;
        } else {
          // LOW: one draw only (the near mesh, from the LOW file)
          for (const mesh of low ? setup.coinNear : setup.coinFar) mesh.setMatrixAt(low ? nN : nF, tmp.m);
          if (low) { nearPh?.setX(nN, c.ph); nN++; } else { farPh?.setX(nF, c.ph); nF++; }
        }
      }
      if (TEST) TEST.drawn.coins = nN + nF;
      for (const [ms, n, ph] of [[setup.coinNear, nN, nearPh], [setup.coinFar, nF, farPh]] as const) {
        for (const mesh of ms) {
          mesh.count = n;
          mesh.instanceMatrix.needsUpdate = true;
          if (n > 0) mesh.computeBoundingSphere();
        }
        if (ph) ph.needsUpdate = true;
      }
    }

    // ---- catch-up fish (the player's own; none at level 0)
    {
      const me = st.seals[seat];
      const lod = low ? 0 : (prof.lodTable === 'medium' ? 22 : FISH_LOD_DIST) * prof.lodScale;
      let nN = 0, nF = 0;
      for (const f of setup.fish) {
        const id = f.p.id;
        const forced = TEST?.level ?? null;
        const vis = me !== undefined && (forced !== null ? (f.p.tier ?? 1) <= forced && !pickupTaken(st, 'catchup', seat, id) : catchupVisible(st, seat, f.p));
        const was = setup.was.get(id) ?? false;
        if (vis && !was) setup.shown.set(id, t);
        if (!vis && was) setup.hidden.set(id, t);
        setup.was.set(id, vis);
        const popT = setup.pop.get(`f${id}`);
        const k = popT === undefined ? -1 : (t - popT) / POP_S;
        const hk = (t - (setup.hidden.get(id) ?? -99)) / SHOW_S;
        const popping = k >= 0 && k < 1;
        if (!vis && !popping && !(hk >= 0 && hk < 1)) continue;
        const d2 = cam.distanceToSquared(f.pos);
        if (d2 > show2) continue;
        let sc = FISH_SIZE_GOLD * setup.fishUnit, lift = 0;
        if (popping) {
          sc *= k < 0.3 ? 1 + 0.35 * Math.sin((k / 0.3) * Math.PI) : 1.15 * (1 - (k - 0.3) / 0.7) ** 2;
          lift = k * 0.5;
        } else if (!vis) {
          sc *= 1 - hk; // the level fell back: it shrinks away
        } else {
          const sk = (t - (setup.shown.get(id) ?? -99)) / SHOW_S;
          if (sk >= 0 && sk < 1) sc *= 1 - (1 - sk) ** 3; // appears with an ease-out
        }
        const bob = Math.sin(t * 2.2 + f.ph * 6.28) * 0.06;
        tmp.off.set(0, FISH_HOVER + bob + lift, 0);
        tmp.q.setFromAxisAngle(UP, t * 0.9 + f.ph * 6.28);
        tmp.s.setScalar(sc);
        tmp.local.compose(tmp.off, tmp.q, tmp.s);
        tmp.m.copy(f.base).multiply(tmp.local);
        if (low || d2 >= lod * lod) {
          // LOW: the far LOD only (one draw)
          for (const mesh of setup.fishFar) mesh.setMatrixAt(nF, tmp.m);
          nF++;
        } else {
          for (const mesh of setup.fishNear) mesh.setMatrixAt(nN, tmp.m);
          nN++;
        }
      }
      if (TEST) TEST.drawn.fish = nN + nF;
      for (const [ms, n] of [[setup.fishNear, nN], [setup.fishFar, nF]] as const) {
        for (const mesh of ms) {
          mesh.count = n;
          mesh.instanceMatrix.needsUpdate = true;
          if (n > 0) mesh.computeBoundingSphere();
        }
      }
    }
  });

  return <primitive object={setup.group} />;
}
