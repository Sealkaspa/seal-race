/**
 * Glacier Run's orca (the glacier-orca model, about 9.5 m): a 4-5 s scene once per race, started by the
 * local player's own distance along the track as they reach the fish river. Scenery only: no collision, no
 * camera move, nothing the sim reads.
 *  1. the tease: it porpoises along the river beside the player, a little ahead (fin and back out of the
 *     water twice, spray behind it);
 *  2. the leap (where and when: glacierLayout.ts `orca`): out of the river on one bank, over the road with a
 *     slight twist (its shadow sweeping over the road, a spray trail streaming off its tail and belly), into the river on the other;
 *  3. the splash: into the river on the other side: a spray burst, ripple rings on the water, a deep whoosh at
 *     the launch, a heavy splash and the crowd's cheer.
 * On rare races (seeded: the same for everyone in the race) it leaps back the other way. The particles are the
 * existing dive-splash and surface puffs, fewer on Low.
 */
import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { AdditiveBlending, CanvasTexture, Group, Matrix4, Mesh, MeshBasicMaterial, PlaneGeometry, RingGeometry, Vector3 } from 'three';
import { getModel } from '../models/ModelLibrary';
import { frameAt, makeFrame } from '../trackPath';
import { glacierLayout } from './glacierLayout';
import type { TrackPath } from '../trackPath';
import { hash01 } from '../trackGeometry';
import { frameShared } from '../shared';
import { PLAYER_SEAT } from '../../game/loop';
import { fxDiveSplash, fxSurface } from '../Effects';
import { profile } from '../look/quality';
import { useUi } from '../../store';
import { playSound, playSoundAt } from '../../audio';

const ORCA = 'glacier-orca';
const ORCA_LEN = 9.5;
/** Model units: the body's half height (the pivot is the base) and the dorsal fin's top. */
const ORCA_MID = 0.28;
const ORCA_FIN = 0.56;
const TEASE_T = 1.5;
/** The tease runs at most this long before the leap (it ends when the player reaches the layout's trigger). */
const TEASE_MAX = 3;
const SPLASH_T = 1.8;

export interface OrcaJump { from: Vector3; to: Vector3; apex: number }
export interface OrcaPlan {
  /** The tease starts when the player passes here (m); the leap when they pass `jumpAt`. */
  teaseAt: number;
  jumpAt: number;
  /** The fin's lateral offset during the tease (m: the launch bank's river). */
  finLat: number;
  water: number;
  /** The road's height under the arc, the leap's duration (s). */
  road: number;
  flight: number;
  jumps: OrcaJump[];
}

/** The scene from the layout's jump (glacierLayout.ts: launch, land, apex, trigger, flight time). */
export function orcaPlan(path: TrackPath, seed: number): OrcaPlan | null {
  const o = glacierLayout(path).orca[0];
  if (!o) return null;
  const from = new Vector3(...o.launch), to = new Vector3(...o.land);
  const f = frameAt(path, o.crossS, makeFrame());
  const finLat = from.clone().sub(f.p).dot(f.r);
  const jumps: OrcaJump[] = [{ from, to, apex: o.apex[1] }];
  // on rare races (seeded: the same for everyone in the race) it leaps back the other way
  if (hash01(seed % 9973, 77) < 0.18) jumps.push({ from: to.clone(), to: from.clone(), apex: o.apex[1] - 1 });
  return { teaseAt: o.triggerS - 36, jumpAt: o.triggerS, finLat, water: (o.launch[1] + o.land[1]) / 2, road: o.apex[1] - o.apexH, flight: o.flightS, jumps };
}

/** Where the leap is at u (0..1): the body's middle and its direction of travel; returns the body twist. */
function jumpPose(j: OrcaJump, water: number, u: number, pos: Vector3, fwd: Vector3): number {
  const depth = 2.4;
  const peak = j.apex - water;
  pos.lerpVectors(j.from, j.to, u);
  pos.y = water - depth + (peak + depth) * 4 * u * (1 - u);
  const dy = (peak + depth) * 4 * (1 - 2 * u);
  fwd.copy(j.to).sub(j.from).setY(0).add(new Vector3(0, dy, 0)).normalize();
  return Math.sin(u * Math.PI) * 0.55;
}

/** A soft dark blot on the road under the orca. */
function shadowMesh(): Mesh {
  const c = document.createElement('canvas');
  c.width = 128; c.height = 64;
  const g = c.getContext('2d')!;
  g.save();
  g.scale(1, 0.5);
  const grd = g.createRadialGradient(64, 64, 4, 64, 64, 62);
  grd.addColorStop(0, 'rgba(14,34,52,0.8)');
  grd.addColorStop(1, 'rgba(14,34,52,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 128, 128);
  g.restore();
  const m = new Mesh(new PlaneGeometry(1, 0.5).rotateX(-Math.PI / 2), new MeshBasicMaterial({
    map: new CanvasTexture(c), transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
  }));
  m.name = 'orca-shadow';
  m.renderOrder = 2;
  m.visible = false;
  return m;
}

/** A ripple ring on the water (additive, grows and fades). */
function rippleMesh(): Mesh {
  const m = new Mesh(new RingGeometry(0.82, 1, 48).rotateX(-Math.PI / 2), new MeshBasicMaterial({ color: '#e9fbff', transparent: true, opacity: 0, depthWrite: false, blending: AdditiveBlending }));
  m.name = 'orca-ripple';
  m.visible = false;
  return m;
}

export function GlacierOrca({ path }: { path: TrackPath }) {
  const seed = useUi((s) => s.seed);
  const plan = useMemo(() => orcaPlan(path, seed), [path, seed]);
  const built = useMemo(() => {
    const model = getModel(ORCA);
    if (!plan || model.source !== 'glb') return null;
    const root = new Group();
    root.name = 'orca-scene';
    const body = new Group();
    body.name = 'orca';
    body.matrixAutoUpdate = false;
    body.visible = false;
    for (const p of model.parts) body.add(new Mesh(p.geometry, p.material));
    const shadow = shadowMesh();
    const rings = [rippleMesh(), rippleMesh()];
    root.add(body, shadow, ...rings);
    return { root, body, shadow, rings };
  }, [plan]);
  useEffect(() => () => {
    if (!built) return;
    for (const m of [built.shadow, ...built.rings]) { m.geometry.dispose(); const mat = m.material as MeshBasicMaterial; mat.map?.dispose(); mat.dispose(); }
  }, [built]);
  // t: seconds since the tease started (-1: waiting for the player)
  const st = useRef({ t: -1, done: false, cues: new Set<string>(), drip: 0, wake: 0, leap: -1 });
  const tmp = useMemo(() => ({ p: new Vector3(), f: new Vector3(), x: new Vector3(), y: new Vector3(), z: new Vector3(), m: new Matrix4(), k: new Vector3(ORCA_LEN, ORCA_LEN, ORCA_LEN), fr: makeFrame() }), []);
  useEffect(() => {
    if (!import.meta.env.DEV && !location.search.includes('lookfx=1')) return;
    const w = window as unknown as { __orca?: unknown };
    // test hook: start the scene now, or hold it at a time (s) for frame shots
    w.__orca = { fire: () => { st.current = { t: 0, done: true, cues: new Set(), drip: 0, wake: 0, leap: -1 }; }, plan, at: () => st.current.t };
    return () => { delete w.__orca; };
  }, [plan]);

  useFrame((_, dt) => {
    if (!built || !plan) return;
    const S = st.current;
    const ps = frameShared.s[PLAYER_SEAT] ?? 0;
    if (S.t < 0) {
      if (S.done || !(ps > plan.teaseAt && ps < plan.teaseAt + 60)) return;
      S.done = true;
      S.t = 0;
    }
    S.t += Math.min(dt, 0.05);
    const light = profile().gfx === 0;
    const once = (k: string) => (S.cues.has(k) ? false : (S.cues.add(k), true));
    const place = (roll: number) => {
      // the model's nose is -X and its back +Y
      tmp.x.copy(tmp.f).negate();
      tmp.y.set(0, 1, 0).addScaledVector(tmp.f, -tmp.f.y).normalize().applyAxisAngle(tmp.f, roll);
      tmp.z.crossVectors(tmp.x, tmp.y).normalize();
      tmp.m.makeBasis(tmp.x, tmp.y, tmp.z).scale(tmp.k).setPosition(tmp.p.clone().addScaledVector(tmp.y, -ORCA_MID * ORCA_LEN));
      built.body.matrix.copy(tmp.m);
      built.body.matrixWorldNeedsUpdate = true;
      built.body.visible = true;
    };
    built.body.visible = false;
    built.shadow.visible = false;
    const t = S.t;
    // 1. the tease, until the player reaches the leap's trigger
    if (S.leap < 0 && (ps >= plan.jumpAt || t > TEASE_MAX)) S.leap = t;
    if (S.leap < 0) {
      const f = frameAt(path, ps + 45, tmp.fr);
      tmp.f.set(f.t.x, 0, f.t.z).normalize();
      tmp.p.copy(f.p).addScaledVector(f.r, plan.finLat);
      // only the fin and a little of the back above the water (the river ice hides the rest), sinking at the end
      // porpoising: the back and fin rise out of the river twice, the second time sinking for the leap
      const hump = Math.max(0, Math.sin((t / TEASE_T) * Math.PI * 2 - 0.3)) * (t < TEASE_T ? 1 : 0);
      tmp.p.y = plan.water - (ORCA_FIN - ORCA_MID) * ORCA_LEN + 0.6 + hump * 2.6;
      if (hump > 0) { tmp.f.y = Math.cos((t / TEASE_T) * Math.PI * 2 - 0.3) * 0.45; tmp.f.normalize(); }
      place(0);
      S.wake += dt;
      if (S.wake > (light ? 0.2 : 0.1)) {
        S.wake = 0;
        fxSurface(tmp.p.clone().setY(plan.water + 0.15).addScaledVector(tmp.f, -0.15 * ORCA_LEN));
      }
      return;
    }
    // 2. the leap(s), 3. the splash
    const BREACH_T = plan.flight;
    const jumps = plan.jumps;
    let tj = t - S.leap;
    for (let i = 0; i < jumps.length; i++) {
      const j = jumps[i]!;
      if (tj < BREACH_T) {
        const u = tj / BREACH_T;
        const roll = jumpPose(j, plan.water, u, tmp.p, tmp.f);
        const road = plan.road;
        place(i % 2 ? -roll : roll);
        if (once(`out${i}`)) {
          fxDiveSplash(j.from.clone().setY(plan.water + 0.2), light ? 1.8 : 2.6);
          playSoundAt('swish', j.from.x, j.from.y, j.from.z, { rate: 0.5, gain: 1.6 });
        }
        S.drip += dt;
        // a bright spray trail off its tail and belly while it is out of the water (fewer puffs on Low)
        if (tmp.p.y > plan.water + 0.5 && S.drip > (light ? 0.12 : 0.05)) {
          S.drip = 0;
          fxSurface(tmp.p.clone().addScaledVector(tmp.f, -0.45 * ORCA_LEN));
          if (!light) fxSurface(tmp.p.clone().addScaledVector(tmp.f, -0.1 * ORCA_LEN).addScaledVector(tmp.y, -0.22 * ORCA_LEN));
        }
        const h = tmp.p.y - road;
        if (h > 0) {
          built.shadow.visible = true;
          built.shadow.position.set(tmp.p.x, road + 0.08, tmp.p.z);
          built.shadow.rotation.set(0, Math.atan2(-tmp.f.z, tmp.f.x), 0);
          const k = ORCA_LEN * (0.9 + h * 0.04);
          built.shadow.scale.set(k, 1, k);
          (built.shadow.material as MeshBasicMaterial).opacity = Math.max(0.15, 0.85 - h * 0.05);
        }
        if (u > 0.86 && once(`in${i}`)) {
          const at = j.to.clone().setY(plan.water + 0.2);
          fxDiveSplash(at, light ? 2.4 : 3.6);
          if (!light) { fxDiveSplash(at.clone().addScaledVector(tmp.f.clone().setY(0).normalize(), 2.5), 2.2); fxSurface(at); }
          playSoundAt('splash', at.x, at.y, at.z, { rate: 0.7, gain: 1.8 });
          if (i === 0) setTimeout(() => playSound('cheer', { gain: 0.55 }), 450);
        }
        return;
      }
      const gap = i < jumps.length - 1 ? 0.9 : SPLASH_T;
      if (tj < BREACH_T + SPLASH_T) {
        const v = (tj - BREACH_T) / SPLASH_T;
        built.rings.forEach((r, k) => {
          const w = Math.max(0, v - k * 0.22) / (1 - k * 0.22);
          r.visible = w > 0 && w < 1;
          r.position.copy(j.to).setY(plan.water + 0.06);
          r.scale.setScalar(1.5 + w * 9);
          (r.material as MeshBasicMaterial).opacity = 0.55 * (1 - w) * (1 - w);
        });
      }
      tj -= BREACH_T + gap;
      if (tj < 0) return;
    }
    S.t = -1;
    S.leap = -1;
    for (const r of built.rings) r.visible = false;
  });
  return built ? <primitive object={built.root} /> : null;
}
